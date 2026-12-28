/**
 * 官方多源订阅、safeStorage 加密令牌、同信任域橱窗解锁、官方 CRL、跨源防护与实体绑定 `scopeTag` 单测。
 */
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '../../src/main/bedrock/api'
import { GinkoError } from '@ginko/browser-core'
import {
  DEFAULT_PACKAGE_REGISTRY_URL,
  OFFICIAL_PUBLIC_FEED_ID,
  type PlatformPackageAuthor,
  type StoreRevokedEntry,
} from '@ginko/desktop-contracts'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CatalogValidationError,
  fetchWithTimeout,
  parseStoreCatalog,
  PKG_FEEDS_SETTING_KEY,
  PKG_FEED_TOKEN_SETTING_PREFIX,
  type FeedSafeStoragePort,
} from '../../src/main/plugins/packages/feeds'
import {
  PKG_ENTITY_BINDINGS_SETTING_KEY,
  pruneDeletedSessionFromEntityBindings,
  readAllEntityBindings,
  readPackageEntityBindings,
  syncPackageEntityBindings,
} from '../../src/main/plugins/packages/primitives'
import {
  enforceCatalogRevocations,
  lastCatalogSeqForFeed,
  PackageRuntime,
  readPackageRegistry,
  startPackageFromDisk,
} from '../../src/main/plugins/packages/registry'
import { PackageStoreService, type StoreFetchFn } from '../../src/main/plugins/packages/store'
import { canonicalReleaseMetaPayload, packDirectoryToGpkg } from '../../src/main/plugins/packages/verify-archive'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function createTempDir(prefix = 'ginko-mfeed-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function createFakeSafeStorage(available = true): FeedSafeStoragePort {
  return {
    isAsyncEncryptionAvailable: async () => available,
    encryptStringAsync: async (plainText: string) => {
      if (!available) throw new Error('unavailable')
      return Buffer.from(`enc:${Buffer.from(plainText, 'utf8').toString('hex')}`, 'utf8')
    },
    decryptStringAsync: async (encrypted: Buffer) => {
      if (!available) throw new Error('unavailable')
      const text = encrypted.toString('utf8')
      if (!text.startsWith('enc:')) throw new Error('corrupt')
      return { result: Buffer.from(text.slice(4), 'hex').toString('utf8'), shouldReEncrypt: false }
    },
  }
}

function makeKeypair(keyId: string) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return {
    keyId,
    publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKey,
  }
}

type TestFeedPkgInput = {
  id: string
  version: string
  origins: string[]
  access?: 'public' | 'private'
  author?: PlatformPackageAuthor
  showcaseOnly?: boolean
  extendsPackage?: string
  extensionEntry?: string
}

type SignedFeedServer = {
  baseUrl: string
  keyId: string
  publicPem: string
  requireToken?: string
  receivedRequests: Array<{ url: string; auth: string | undefined; redirect: string | undefined }>
  publish(opts: { seq: number; packages: TestFeedPkgInput[]; revoked?: StoreRevokedEntry[] }): void
  handle(url: string, init?: { headers?: Record<string, string>; redirect?: string }): ReturnType<StoreFetchFn>
}

function createSignedFeedServer(opts: {
  baseUrl: string
  keypair: ReturnType<typeof makeKeypair>
  requireToken?: string
}): SignedFeedServer {
  const files = new Map<string, Buffer>()
  let etag = '"seq-0"'
  const receivedRequests: SignedFeedServer['receivedRequests'] = []

  const server: SignedFeedServer = {
    baseUrl: opts.baseUrl.replace(/\/+$/, ''),
    keyId: opts.keypair.keyId,
    publicPem: opts.keypair.publicPem,
    ...(opts.requireToken === undefined ? {} : { requireToken: opts.requireToken }),
    receivedRequests,
    publish({ seq, packages, revoked }) {
      files.clear()
      const stageRoot = createTempDir('ginko-feed-stage-')
      const catalogPackages: Record<string, unknown>[] = []

      for (const item of packages) {
        const display = {
          name: `包 ${item.id}`,
          shortBadge: item.id.slice(0, 2).toUpperCase(),
          accent: 'indigo',
          description: `测试包 ${item.id}`,
          category: 'tools',
          portals: [{ name: '入口', desc: '测试入口', url: `${item.origins[0]}/home` }],
        }
        const summary: Record<string, unknown> = {
          origins: item.origins,
          downloadHosts: [],
          writeActions: [],
          hasCompanion: false,
          ...(item.extendsPackage ? { extendsPackage: item.extendsPackage } : {}),
        }
        const kind = item.extendsPackage ? 'extension' : 'platform'

        if (item.showcaseOnly === true) {
          catalogPackages.push({
            id: item.id,
            kind,
            access: 'private',
            latest: item.version,
            ...(item.author === undefined ? {} : { author: item.author }),
            display,
            summary,
            versions: [],
          })
          continue
        }

        const pkgKey = `${item.id}@${item.version}`
        const pkgDir = join(stageRoot, pkgKey)
        mkdirSync(pkgDir, { recursive: true })
        const authorYaml =
          item.author === undefined
            ? ''
            : `author:\n  id: ${item.author.id}\n  name: ${item.author.name}\n${
                item.author.contact ? `  contact: "${item.author.contact}"\n` : ''
              }`
        const accessYaml = item.access === undefined ? '' : `access: ${item.access}\n`
        const extYaml = item.extendsPackage
          ? `extendsPackage: ${item.extendsPackage}\nextensionEntry: ${item.extensionEntry ?? 'extension/index.cjs'}\n`
          : ''
        if (item.extendsPackage) {
          mkdirSync(join(pkgDir, 'extension'), { recursive: true })
          writeFileSync(join(pkgDir, item.extensionEntry ?? 'extension/index.cjs'), 'module.exports = {}\n', 'utf8')
        }

        writeFileSync(
          join(pkgDir, 'package.yaml'),
          `id: ${item.id}
version: ${item.version}
sdk: 1
kind: ${kind}
${authorYaml}${accessYaml}${extYaml}display:
  name: 包 ${item.id}
  shortBadge: ${item.id.slice(0, 2).toUpperCase()}
  accent: indigo
  description: 测试包 ${item.id}
  category: tools
  portals:
    - name: 入口
      desc: 测试入口
      url: ${item.origins[0]}/home
origins:
${item.origins.map((o) => `  - ${o}`).join('\n')}
`,
          'utf8',
        )

        const { archive, archiveSha256, dirSha256 } = packDirectoryToGpkg(pkgDir)
        const artifactUrl = `packages/${item.id}/${pkgKey}.gpkg`
        const metaUrl = `packages/${item.id}/${pkgKey}.meta.json`
        files.set(artifactUrl, archive)

        const publishedAt = '2026-12-25T00:00:00.000Z'
        const metaBody = {
          schemaVersion: 1 as const,
          id: item.id,
          version: item.version,
          sdk: 1 as const,
          publishedAt,
          archiveSha256,
          dirSha256,
        }
        const metaSig = sign(null, canonicalReleaseMetaPayload(metaBody), opts.keypair.privateKey).toString('base64')
        files.set(
          metaUrl,
          Buffer.from(
            JSON.stringify({ ...metaBody, algorithm: 'ed25519', keyId: opts.keypair.keyId, signature: metaSig }),
            'utf8',
          ),
        )

        catalogPackages.push({
          id: item.id,
          kind,
          ...(item.access === undefined ? {} : { access: item.access }),
          latest: item.version,
          ...(item.author === undefined ? {} : { author: item.author }),
          display,
          versions: [
            {
              version: item.version,
              sdk: 1,
              publishedAt,
              changelog: `发布 ${item.version}`,
              artifactUrl,
              metaUrl,
              sizeBytes: archive.length,
              archiveSha256,
              dirSha256,
              summary,
            },
          ],
        })
      }

      const catalog = {
        schemaVersion: 1,
        seq,
        publishedAt: '2026-12-25T00:00:00.000Z',
        packages: catalogPackages,
        ...(revoked === undefined ? {} : { revoked }),
      }
      const catalogBytes = Buffer.from(JSON.stringify(catalog), 'utf8')
      const catalogSig = sign(null, catalogBytes, opts.keypair.privateKey).toString('base64')
      files.set('catalog.json', catalogBytes)
      files.set(
        'catalog.json.sig',
        Buffer.from(JSON.stringify({ algorithm: 'ed25519', keyId: opts.keypair.keyId, signature: catalogSig }), 'utf8'),
      )
      etag = `"seq-${seq}"`
    },
    async handle(url, init) {
      receivedRequests.push({ url, auth: init?.headers?.['Authorization'], redirect: init?.redirect })
      if (opts.requireToken !== undefined && init?.headers?.['Authorization'] !== `Bearer ${opts.requireToken}`) {
        return {
          ok: false,
          status: 401,
          headers: { get: () => null },
          arrayBuffer: async () => new ArrayBuffer(0),
          text: async () => 'Unauthorized',
        }
      }
      const rel = url.slice(server.baseUrl.length + 1)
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
    },
  }
  return server
}

function createMultiFeedRouter(servers: readonly SignedFeedServer[]): StoreFetchFn {
  return async (url, init) => {
    const matched = servers.find((s) => url.startsWith(`${s.baseUrl}/`))
    if (matched === undefined) {
      return {
        ok: false,
        status: 404,
        headers: { get: () => null },
        arrayBuffer: async () => new ArrayBuffer(0),
        text: async () => 'Unknown Host',
      }
    }
    return matched.handle(url, init)
  }
}

function makeTestContext(userDataDir: string) {
  const settings = new Map<string, unknown>()
  const audits: Record<string, unknown>[] = []
  const warnings: string[] = []
  let now = 1_765_600_000_000
  const ctx = new Context()
  ctx.provide('core', {
    paths: { userDataDir },
    appVersion: '0.6.0',
    clock: { now: () => (now += 10) },
    store: {
      getSetting: (key: string) => settings.get(key),
      setSetting: (key: string, value: unknown) => {
        settings.set(key, value)
      },
      deleteSetting: (key: string) => {
        settings.delete(key)
      },
    },
    onAudit: (entry: Record<string, unknown>) => audits.push(entry),
    onWarning: (msg: string) => warnings.push(msg),
  } as never)
  return { ctx, settings, audits, warnings }
}

describe('catalog-validation：私有橱窗、author/access 与 extendsPackage/hasCompanion 摘要校验', () => {
  it('接受 access=private 且 versions=[] 的橱窗条目，拒绝 public 空版本', () => {
    const valid = parseStoreCatalog({
      schemaVersion: 1,
      seq: 3,
      publishedAt: '2026-12-25T00:00:00.000Z',
      packages: [
        {
          id: 'vault-pro',
          kind: 'extension',
          access: 'private',
          latest: '1.2.0',
          author: { id: 'ginko-team', name: 'Ginko Team', contact: 'support@example.com', url: 'https://example.com' },
          display: {
            name: '私有套件',
            shortBadge: '私',
            accent: 'violet',
            description: '需私有源解锁',
            category: 'analytics',
            portals: [{ name: '后台', desc: '入口', url: 'https://vault.example.com/app' }],
          },
          summary: {
            origins: ['https://vault.example.com'],
            downloadHosts: [],
            writeActions: [],
            hasCompanion: false,
            extendsPackage: 'core-host',
          },
          versions: [],
        },
      ],
    })

    expect(valid.packages).toHaveLength(1)
    expect(valid.packages[0]?.access).toBe('private')
    expect(valid.packages[0]?.author?.id).toBe('ginko-team')
    expect(valid.packages[0]?.versions).toEqual([])
    expect(valid.packages[0]?.summary?.extendsPackage).toBe('core-host')

    expect(() =>
      parseStoreCatalog({
        schemaVersion: 1,
        seq: 3,
        publishedAt: '2026-12-25T00:00:00.000Z',
        packages: [
          {
            id: 'empty-pub',
            kind: 'platform',
            access: 'public',
            latest: '1.0.0',
            display: {
              name: '空公开包',
              shortBadge: '空',
              accent: 'slate',
              description: '非法空公开包',
              category: 'tools',
              portals: [],
            },
            versions: [],
          },
        ],
      }),
    ).toThrow(CatalogValidationError)
  })
})

describe('官方多源橱窗解锁、拒绝退役 custom-key 与归属锁', () => {
  it('private 橱窗禁直下；official 私有源 + Token 且 author.id 匹配时解锁；拒绝添加 custom-key 源', async () => {
    const root = createTempDir()
    const { ctx, settings } = makeTestContext(root)
    const runtime = new PackageRuntime(() => ctx)
    const officialKey = makeKeypair('test-official-2026')
    const secretToken = 'ginko_priv_tok_super_secret_999'

    const officialPublic = createSignedFeedServer({
      baseUrl: 'https://official-pub.test/v1',
      keypair: officialKey,
    })
    const officialPrivate = createSignedFeedServer({
      baseUrl: 'https://official-priv.test/v1',
      keypair: officialKey,
      requireToken: secretToken,
    })

    const authorOfficial: PlatformPackageAuthor = {
      id: 'official-author',
      name: 'Official Org',
      contact: 'hello@example.com',
    }

    officialPublic.publish({
      seq: 2,
      packages: [
        { id: 'pub-core', version: '1.0.0', origins: ['https://pub.example.com'], author: authorOfficial },
        {
          id: 'priv-ext',
          version: '2.0.0',
          origins: ['https://priv.example.com'],
          access: 'private',
          author: authorOfficial,
          extendsPackage: 'pub-core',
          showcaseOnly: true,
        },
      ],
    })

    const store = new PackageStoreService(ctx, runtime, {
      registryUrl: officialPublic.baseUrl,
      trustRoots: { [officialKey.keyId]: officialKey.publicPem },
      fetchImpl: createMultiFeedRouter([officialPublic, officialPrivate]),
      safeStorage: createFakeSafeStorage(true),
      autoCheck: false,
    })

    // 1. 仅刷新官方公开源：priv-ext 为私有橱窗，严禁预览与直下
    const state1 = await store.refresh()
    expect(state1.catalog?.packages.find((p) => p.id === 'priv-ext')?.versions).toEqual([])
    await expect(store.previewInstall('priv-ext')).rejects.toMatchObject({
      code: 'PACKAGE_INVALID',
      details: { packageCode: 'PRIVATE_SHOWCASE_LOCKED' },
    })

    // 2. 退役的 custom-key 模式一律拒绝
    await expect(
      store.addFeed({
        id: 'evil-custom',
        name: '自定义源',
        url: 'https://custom.test/v1',
        trustMode: 'custom-key' as never,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })

    // 3. 添加官方私有源 + Bearer Token：先验证 author.id 不匹配时拒绝解锁
    const addedPriv = await store.addFeed({
      id: 'official-priv',
      name: '官方私有源',
      url: officialPrivate.baseUrl,
      trustMode: 'official',
      authToken: secretToken,
    })
    expect(addedPriv.feed.hasAuthToken).toBe(true)
    expect(JSON.stringify(addedPriv.feed)).not.toContain(secretToken)
    expect(JSON.stringify(store.listFeeds())).not.toContain(secretToken)
    expect(JSON.stringify(store.getState())).not.toContain(secretToken)
    expect(JSON.stringify(settings.get(PKG_FEEDS_SETTING_KEY))).not.toContain(secretToken)
    expect(String(settings.get(`${PKG_FEED_TOKEN_SETTING_PREFIX}official-priv`))).not.toContain(secretToken)

    officialPrivate.publish({
      seq: 1,
      packages: [
        {
          id: 'priv-ext',
          version: '2.0.0',
          origins: ['https://priv.example.com'],
          access: 'private',
          extendsPackage: 'pub-core',
          author: { id: 'wrong-author', name: 'Wrong' },
        },
      ],
    })
    const stateMismatch = await store.refresh('official-priv')
    expect(stateMismatch.catalog?.packages.find((p) => p.id === 'priv-ext')?.versions).toEqual([])

    // 4. author.id 匹配时正式解锁，安装后锁定归属 feedId 且 resolvePackageFeedUrl 不泄 Token
    officialPrivate.publish({
      seq: 2,
      packages: [
        {
          id: 'priv-ext',
          version: '2.0.0',
          origins: ['https://priv.example.com'],
          access: 'private',
          extendsPackage: 'pub-core',
          author: authorOfficial,
        },
      ],
    })
    const stateUnlocked = await store.refresh('official-priv')
    const unlockedEntry = stateUnlocked.catalog?.packages.find((p) => p.id === 'priv-ext')
    expect(unlockedEntry?.feedId).toBe('official-priv')
    expect(unlockedEntry?.trustMode).toBe('official')
    expect(unlockedEntry?.versions).toHaveLength(1)

    const preview = await store.previewInstall('priv-ext')
    expect(preview.feedId).toBe('official-priv')
    expect(preview.trustMode).toBe('official')
    expect(preview.extendsPackage).toBe('pub-core')
    expect(preview.access).toBe('private')

    const installed = await store.installOrUpgrade('priv-ext', '2.0.0', {
      expectedDirSha256: preview.dirSha256,
      mode: 'install',
      isCurrentlyStarted: false,
    })
    expect(installed.installed.feedId).toBe('official-priv')
    expect(installed.installed.extendsPackage).toBe('pub-core')
    expect(store.resolvePackageFeedUrl('priv-ext')).toBe(officialPrivate.baseUrl)
    expect(store.resolvePackageFeedUrl('priv-ext')).not.toContain(secretToken)
    expect(store.resolvePackageFeedUrl('non-existent')).toBe(officialPublic.baseUrl)
    expect(officialPrivate.receivedRequests.every((r) => r.redirect === 'manual')).toBe(true)
  })
})

describe('跨源重定向 Authorization 防护（确定性单测）', () => {
  it('同源跳转携带 Bearer Token；跨域跳转严格剥离且即便跳回原源也永不重附；reject/超5跳/降级均拒', async () => {
    const token = 'tok_redirect_secret_123'
    const calls: Array<{ url: string; auth: string | undefined; redirect: string | undefined }> = []

    const stripFetch: StoreFetchFn = async (url, init) => {
      calls.push({ url, auth: init?.headers?.['Authorization'], redirect: init?.redirect })
      if (url === 'https://feed.example.com/v1/catalog.json') {
        return {
          ok: false,
          status: 302,
          headers: { get: (k) => (k.toLowerCase() === 'location' ? '/v2/catalog.json' : null) },
          arrayBuffer: async () => new ArrayBuffer(0),
          text: async () => '',
        }
      }
      if (url === 'https://feed.example.com/v2/catalog.json') {
        return {
          ok: false,
          status: 302,
          headers: { get: (k) => (k.toLowerCase() === 'location' ? 'https://cdn.other.test/catalog.json' : null) },
          arrayBuffer: async () => new ArrayBuffer(0),
          text: async () => '',
        }
      }
      if (url === 'https://cdn.other.test/catalog.json') {
        return {
          ok: false,
          status: 307,
          headers: { get: (k) => (k.toLowerCase() === 'location' ? 'https://feed.example.com/final.json' : null) },
          arrayBuffer: async () => new ArrayBuffer(0),
          text: async () => '',
        }
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        arrayBuffer: async () => new ArrayBuffer(0),
        text: async () => '{}',
      }
    }

    const resp = await fetchWithTimeout(
      stripFetch,
      'https://feed.example.com/v1/catalog.json',
      {},
      { authToken: token },
    )
    expect(resp.status).toBe(200)
    expect(calls).toEqual([
      { url: 'https://feed.example.com/v1/catalog.json', auth: `Bearer ${token}`, redirect: 'manual' },
      { url: 'https://feed.example.com/v2/catalog.json', auth: `Bearer ${token}`, redirect: 'manual' },
      { url: 'https://cdn.other.test/catalog.json', auth: undefined, redirect: 'manual' },
      { url: 'https://feed.example.com/final.json', auth: undefined, redirect: 'manual' },
    ])

    await expect(
      fetchWithTimeout(
        stripFetch,
        'https://feed.example.com/v1/catalog.json',
        {},
        { authToken: token, crossOriginRedirectPolicy: 'reject' },
      ),
    ).rejects.toMatchObject({ code: 'PACKAGE_INVALID', details: { packageCode: 'CROSS_ORIGIN_REDIRECT' } })

    const loopFetch: StoreFetchFn = async (url) => ({
      ok: false,
      status: 302,
      headers: { get: (k) => (k.toLowerCase() === 'location' ? `${url}x` : null) },
      arrayBuffer: async () => new ArrayBuffer(0),
      text: async () => '',
    })
    await expect(fetchWithTimeout(loopFetch, 'https://feed.example.com/a', {})).rejects.toMatchObject({
      code: 'PACKAGE_INVALID',
      details: { packageCode: 'TOO_MANY_REDIRECTS' },
    })

    const downgradeFetch: StoreFetchFn = async () => ({
      ok: false,
      status: 302,
      headers: { get: (k) => (k.toLowerCase() === 'location' ? 'http://feed.example.com/plain' : null) },
      arrayBuffer: async () => new ArrayBuffer(0),
      text: async () => '',
    })
    await expect(fetchWithTimeout(downgradeFetch, 'https://feed.example.com/a', {})).rejects.toMatchObject({
      code: 'PACKAGE_INVALID',
      details: { packageCode: 'INSECURE_REDIRECT' },
    })
  })
})

describe('分源防回滚（lastCatalogSeqByFeed + 旧 lastCatalogSeq 迁移）与官方 CRL 合并生效', () => {
  it('旧版 registry.json lastCatalogSeq 无损迁移至 official-public；官方多源独立防回滚；官方 CRL 可拉闸官方私有源已安装包', async () => {
    const root = createTempDir()
    const pkgsDir = join(root, 'packages')
    mkdirSync(pkgsDir, { recursive: true })
    writeFileSync(
      join(pkgsDir, 'registry.json'),
      JSON.stringify({ version: 2, lastCatalogSeq: 7, activeVersions: {}, packages: {} }),
      'utf8',
    )

    const migrated = await readPackageRegistry(pkgsDir)
    expect(migrated.lastCatalogSeq).toBe(7)
    expect(migrated.lastCatalogSeqByFeed[OFFICIAL_PUBLIC_FEED_ID]).toBe(7)
    expect(lastCatalogSeqForFeed(migrated, OFFICIAL_PUBLIC_FEED_ID)).toBe(7)
    expect(lastCatalogSeqForFeed(migrated, 'off-priv')).toBe(0)

    const { ctx } = makeTestContext(root)
    const runtime = new PackageRuntime(() => ctx)
    const officialKey = makeKeypair('off-key')
    const officialPub = createSignedFeedServer({ baseUrl: 'https://off-pub.test/v1', keypair: officialKey })
    const officialPriv = createSignedFeedServer({ baseUrl: 'https://off-priv.test/v1', keypair: officialKey })

    let startedIds: string[] = []
    const store = new PackageStoreService(ctx, runtime, {
      registryUrl: officialPub.baseUrl,
      trustRoots: { [officialKey.keyId]: officialKey.publicPem },
      fetchImpl: createMultiFeedRouter([officialPub, officialPriv]),
      safeStorage: createFakeSafeStorage(true),
      autoCheck: false,
      onCatalogRefreshed: async (catalog) => {
        await enforceCatalogRevocations({
          ctx,
          catalog,
          runtime,
          getStartedPackageIds: () => startedIds,
          detachStoppedWorkspaceViews: () => undefined,
        })
      },
    })

    // 1. official-public 收到 seq=6（< 迁移后的 7）：触发 CATALOG_ROLLBACK
    officialPub.publish({ seq: 6, packages: [{ id: 'base-pkg', version: '1.0.0', origins: ['https://a.test'] }] })
    await expect(store.refresh(OFFICIAL_PUBLIC_FEED_ID)).rejects.toMatchObject({
      code: 'PACKAGE_INVALID',
      details: { packageCode: 'CATALOG_ROLLBACK' },
    })

    // 2. official-public seq=8 与官方私有源 seq=2 独立通过
    officialPub.publish({ seq: 8, packages: [{ id: 'base-pkg', version: '1.0.0', origins: ['https://a.test'] }] })
    await store.addFeed({ id: 'off-priv', name: '官方私有', url: officialPriv.baseUrl, trustMode: 'official' })
    officialPriv.publish({
      seq: 2,
      packages: [{ id: 'priv-pkg', version: '1.0.0', access: 'private', origins: ['https://priv.test'] }],
    })
    const state = await store.refresh()
    expect(state.catalogSeqByFeed?.[OFFICIAL_PUBLIC_FEED_ID]).toBe(8)
    expect(state.catalogSeqByFeed?.['off-priv']).toBe(2)

    // 3. off-priv 回滚到 seq=1 拒止
    officialPriv.publish({
      seq: 1,
      packages: [{ id: 'priv-pkg', version: '1.0.0', access: 'private', origins: ['https://priv.test'] }],
    })
    await expect(store.refresh('off-priv', { force: true })).rejects.toMatchObject({
      code: 'PACKAGE_INVALID',
      details: { packageCode: 'CATALOG_ROLLBACK' },
    })

    // 4. 安装并启动 priv-pkg 后，官方公开源发布 CRL 吊销 priv-pkg 立即停用
    await store.installOrUpgrade('priv-pkg', '1.0.0', { mode: 'install', isCurrentlyStarted: false })
    await startPackageFromDisk(ctx, runtime, 'priv-pkg')
    startedIds = ['priv-pkg']
    expect(runtime.getRunning('priv-pkg')).toBeDefined()

    officialPub.publish({
      seq: 9,
      packages: [{ id: 'base-pkg', version: '1.0.0', origins: ['https://a.test'] }],
      revoked: [{ id: 'priv-pkg', reason: 'official emergency revoke', revokedAt: '2026-12-25T02:00:00Z' }],
    })
    await store.refresh(OFFICIAL_PUBLIC_FEED_ID, { force: true })
    expect(runtime.getRunning('priv-pkg')).toBeUndefined()
  })
})

describe('safeStorage fail-closed、内置官方源更新与重置', () => {
  it('safeStorage 不可用时拒绝明文保存 authToken 且不回显；支持修改与重置 official-public 且禁止删除', async () => {
    const root = createTempDir()
    const { ctx } = makeTestContext(root)
    const runtime = new PackageRuntime(() => ctx)
    const store = new PackageStoreService(ctx, runtime, {
      safeStorage: createFakeSafeStorage(false),
      autoCheck: false,
    })

    const secret = 'tok_never_echo_987654'
    let caught: GinkoError | undefined
    try {
      await store.addFeed({
        id: 'priv-fail',
        name: '私有源',
        url: 'https://priv.example.com/v1',
        trustMode: 'official',
        authToken: secret,
      })
    } catch (err) {
      caught = err as GinkoError
    }
    expect(caught).toBeInstanceOf(GinkoError)
    expect(caught?.code).toBe('STAGE_UNAVAILABLE')
    expect(caught?.message).not.toContain(secret)
    expect(JSON.stringify(caught?.details)).not.toContain(secret)
    expect(store.listFeeds().feeds.some((f) => f.id === 'priv-fail')).toBe(false)

    expect(store.listFeeds().feeds[0]?.id).toBe(OFFICIAL_PUBLIC_FEED_ID)
    expect(store.listFeeds().feeds[0]?.url).toBe(DEFAULT_PACKAGE_REGISTRY_URL)
    expect(store.listFeeds().feeds[0]?.builtin).toBe(true)

    const updated = await store.updateFeed({
      feedId: OFFICIAL_PUBLIC_FEED_ID,
      patch: { url: 'https://mirror.example.com/store/v1/' },
    })
    expect(updated.feed.url).toBe('https://mirror.example.com/store/v1')
    expect(store.getState().registryUrl).toBe('https://mirror.example.com/store/v1')

    const reset = await store.resetOfficialFeed()
    expect(reset.feed.url).toBe(DEFAULT_PACKAGE_REGISTRY_URL)
    expect(store.getState().registryUrl).toBe(DEFAULT_PACKAGE_REGISTRY_URL)

    await expect(store.removeFeed({ feedId: OFFICIAL_PUBLIC_FEED_ID })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })
  })
})

describe('entity-bindings：scopeTag 持久化、兼容旧行与非法值拒止', () => {
  it('同步并读取 scopeTag，兼容无 scopeTag 旧记录，删除附会话保留 scopeTag，非法 scopeTag fail-closed', () => {
    const root = createTempDir()
    const { ctx, settings } = makeTestContext(root)

    settings.set(PKG_ENTITY_BINDINGS_SETTING_KEY, [
      {
        packageId: 'legacy-pkg',
        entityRef: 'entity:legacy_1',
        primarySessionId: 'ses_legacy',
        sessionIds: ['ses_legacy'],
        updatedAt: 1000,
      },
    ])
    const legacy = readAllEntityBindings(ctx)
    expect(legacy).toHaveLength(1)
    expect(legacy[0]?.scopeTag).toBeUndefined()

    const synced = syncPackageEntityBindings(ctx, 'main-pkg', [
      {
        entityRef: 'entity:shop_1',
        primarySessionId: 'ses_1',
        sessionIds: ['ses_1', 'ses_2'],
        scopeTag: 'scope-a',
      },
      {
        entityRef: 'entity:shop_2',
        primarySessionId: 'ses_3',
        sessionIds: ['ses_3'],
      },
    ])
    expect(synced[0]?.scopeTag).toBe('scope-a')
    expect(synced[1]?.scopeTag).toBeUndefined()

    const byPkg = readPackageEntityBindings(ctx, 'main-pkg')
    expect(byPkg.find((b) => b.entityRef === 'entity:shop_1')?.scopeTag).toBe('scope-a')
    expect(byPkg.find((b) => b.entityRef === 'entity:shop_2')?.scopeTag).toBeUndefined()

    expect(pruneDeletedSessionFromEntityBindings(ctx, 'ses_2')).toBe(true)
    const afterPrune = readPackageEntityBindings(ctx, 'main-pkg').find((b) => b.entityRef === 'entity:shop_1')
    expect(afterPrune?.sessionIds).toEqual(['ses_1'])
    expect(afterPrune?.scopeTag).toBe('scope-a')

    expect(() =>
      syncPackageEntityBindings(ctx, 'main-pkg', [
        {
          entityRef: 'entity:bad',
          primarySessionId: 'ses_x',
          sessionIds: ['ses_x'],
          scopeTag: 'bad scope/with*wildcards',
        },
      ]),
    ).toThrow(GinkoError)
  })
})
