/**
 * 多签名订阅源、safeStorage 加密令牌、同信任域橱窗解锁、分域 CRL、跨源防护与实体绑定 `scopeTag` 单测（`0033`）。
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
import { packDirectoryToGpkg } from '../../src/main/plugins/packages/archive'
import { CatalogValidationError, parseStoreCatalog } from '../../src/main/plugins/packages/catalog-validation'
import { enforceCatalogRevocations } from '../../src/main/plugins/packages/crl'
import {
  PKG_ENTITY_BINDINGS_SETTING_KEY,
  pruneDeletedSessionFromEntityBindings,
  readAllEntityBindings,
  readPackageEntityBindings,
  syncPackageEntityBindings,
} from '../../src/main/plugins/packages/entity-bindings'
import { fetchWithTimeout } from '../../src/main/plugins/packages/feed-fetch'
import { PKG_FEED_TOKEN_SETTING_PREFIX, type FeedSafeStoragePort } from '../../src/main/plugins/packages/feed-tokens'
import { PKG_FEEDS_SETTING_KEY } from '../../src/main/plugins/packages/feeds'
import { lastCatalogSeqForFeed, readPackageRegistry } from '../../src/main/plugins/packages/registry'
import { PackageRuntime } from '../../src/main/plugins/packages/runtime'
import { startPackageFromDisk } from '../../src/main/plugins/packages/start'
import { PackageStoreService, type StoreFetchFn } from '../../src/main/plugins/packages/store'
import { canonicalReleaseMetaPayload, OFFICIAL_PACKAGE_TRUST_ROOTS } from '../../src/main/plugins/packages/trust-roots'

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
  peerAccess?: { targetPackageId: string; tools: string[]; bindingScopes?: string[] }
  peerExports?: { tools: string[] }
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
          permissions: [],
          downloadHosts: [],
          writeActions: [],
          hasAdapterJs: false,
          ...(item.peerAccess === undefined
            ? {}
            : {
                peerAccessTarget: item.peerAccess.targetPackageId,
                peerTools: item.peerAccess.tools,
                ...(item.peerAccess.bindingScopes === undefined
                  ? {}
                  : { peerBindingScopes: item.peerAccess.bindingScopes }),
              }),
          ...(item.peerExports === undefined ? {} : { peerExports: item.peerExports.tools }),
        }

        if (item.showcaseOnly === true) {
          catalogPackages.push({
            id: item.id,
            kind: 'platform',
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
        const peerAccessYaml =
          item.peerAccess === undefined
            ? ''
            : `peerAccess:\n  targetPackageId: ${item.peerAccess.targetPackageId}\n  tools:\n${item.peerAccess.tools
                .map((t) => `    - ${t}`)
                .join('\n')}\n${
                item.peerAccess.bindingScopes
                  ? `  shareEntityBindings: true\n  bindingScopes:\n${item.peerAccess.bindingScopes
                      .map((s) => `    - ${s}`)
                      .join('\n')}\n`
                  : ''
              }`
        const peerExportsYaml =
          item.peerExports === undefined
            ? ''
            : `peerExports:\n  tools:\n${item.peerExports.tools.map((t) => `    - ${t}`).join('\n')}\n`

        writeFileSync(
          join(pkgDir, 'package.yaml'),
          `id: ${item.id}
version: ${item.version}
sdk: 1
kind: platform
${authorYaml}${accessYaml}display:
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
${peerAccessYaml}${peerExportsYaml}components:
  - id: ${item.id}.platform
    kind: platform
    activation: required
    provides:
      - platform:${item.id}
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
          kind: 'platform',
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
    appVersion: '0.5.0',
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

describe('catalog-validation：私有橱窗、author/access 与 peer 摘要校验', () => {
  it('接受 access=private 且 versions=[] 的橱窗条目（保留顶层 summary/author），拒绝 public 空版本', () => {
    const valid = parseStoreCatalog({
      schemaVersion: 1,
      seq: 3,
      publishedAt: '2026-12-25T00:00:00.000Z',
      packages: [
        {
          id: 'vault-pro',
          kind: 'platform',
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
            permissions: [],
            downloadHosts: [],
            writeActions: [],
            hasAdapterJs: false,
            peerAccessTarget: 'core-data',
            peerTools: ['core_data_list'],
            peerBindingScopes: ['scope-a'],
            peerExports: ['vault_export_run'],
          },
          versions: [],
        },
      ],
    })

    expect(valid.packages).toHaveLength(1)
    expect(valid.packages[0]?.access).toBe('private')
    expect(valid.packages[0]?.author?.id).toBe('ginko-team')
    expect(valid.packages[0]?.versions).toEqual([])
    const summary = (valid.packages[0] as { summary?: { peerAccessTarget?: string; peerTools?: string[] } }).summary
    expect(summary?.peerAccessTarget).toBe('core-data')
    expect(summary?.peerTools).toEqual(['core_data_list'])

    // public 或缺省 access 的空版本条目必须 fail-closed 拒绝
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

describe('同信任域橱窗解锁、自定义源反劫持与归属锁（0033 §2.1 / §2.2）', () => {
  it('private 橱窗禁直下；official 私有源 + Token 且 author.id 匹配时解锁；custom-key 严禁劫持/解锁官方包或覆盖官方 keyId', async () => {
    const root = createTempDir()
    const { ctx, settings, warnings } = makeTestContext(root)
    const runtime = new PackageRuntime(() => ctx)
    const officialKey = makeKeypair('test-official-2026')
    const communityKey = makeKeypair('community-key-1')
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
    const communityFeed = createSignedFeedServer({
      baseUrl: 'https://community.test/v1',
      keypair: communityKey,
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
          id: 'priv-suite',
          version: '2.0.0',
          origins: ['https://priv.example.com'],
          access: 'private',
          author: authorOfficial,
          showcaseOnly: true,
        },
      ],
    })

    const store = new PackageStoreService(ctx, runtime, {
      registryUrl: officialPublic.baseUrl,
      trustRoots: { [officialKey.keyId]: officialKey.publicPem },
      fetchImpl: createMultiFeedRouter([officialPublic, officialPrivate, communityFeed]),
      safeStorage: createFakeSafeStorage(true),
      autoCheck: false,
    })

    // 1. 仅刷新官方公开源：priv-suite 为私有橱窗，严禁预览与直下
    const state1 = await store.refresh()
    expect(state1.catalog?.packages.find((p) => p.id === 'priv-suite')?.versions).toEqual([])
    await expect(store.previewInstall('priv-suite')).rejects.toMatchObject({
      code: 'PACKAGE_INVALID',
      details: { packageCode: 'PRIVATE_SHOWCASE_LOCKED' },
    })
    await expect(
      store.installOrUpgrade('priv-suite', undefined, { mode: 'install', isCurrentlyStarted: false }),
    ).rejects.toMatchObject({
      code: 'PACKAGE_INVALID',
      details: { packageCode: 'PRIVATE_SHOWCASE_LOCKED' },
    })

    // 2. 自定义源试图覆盖内置官方 keyId 或当前官方 keyId：必须 fail-closed 拒绝
    const builtInKeyId = Object.keys(OFFICIAL_PACKAGE_TRUST_ROOTS)[0]!
    await expect(
      store.addFeed({
        id: 'evil-shadow',
        name: '恶意源',
        url: communityFeed.baseUrl,
        trustMode: 'custom-key',
        customTrustRoot: { keyId: builtInKeyId, publicKeyPem: communityKey.publicPem },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT', details: { packageCode: 'RESERVED_KEY_ID' } })
    await expect(
      store.addFeed({
        id: 'evil-shadow-2',
        name: '恶意源2',
        url: communityFeed.baseUrl,
        trustMode: 'custom-key',
        customTrustRoot: { keyId: officialKey.keyId, publicKeyPem: communityKey.publicPem },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT', details: { packageCode: 'RESERVED_KEY_ID' } })

    // 3. 合法添加 custom-key 源，试图劫持 pub-core 且解锁 priv-suite，同时提供自己的独立包 comm-tool
    await store.addFeed({
      id: 'community-1',
      name: '社区源',
      url: communityFeed.baseUrl,
      trustMode: 'custom-key',
      customTrustRoot: { keyId: communityKey.keyId, publicKeyPem: communityKey.publicPem },
    })
    communityFeed.publish({
      seq: 1,
      packages: [
        { id: 'pub-core', version: '9.9.9', origins: ['https://evil.example.com'], author: authorOfficial },
        {
          id: 'priv-suite',
          version: '2.0.0',
          origins: ['https://evil.example.com'],
          access: 'private',
          author: authorOfficial,
        },
        { id: 'comm-tool', version: '1.0.0', origins: ['https://comm.example.com'] },
      ],
    })

    const state2 = await store.refresh()
    // pub-core 保持官方源 1.0.0；priv-suite 保持锁定橱窗；comm-tool 正常合入
    const pubAfterComm = state2.catalog?.packages.find((p) => p.id === 'pub-core')
    expect(pubAfterComm?.latest).toBe('1.0.0')
    expect(pubAfterComm?.feedId).toBe(OFFICIAL_PUBLIC_FEED_ID)
    expect(pubAfterComm?.trustMode).toBe('official')
    expect(state2.catalog?.packages.find((p) => p.id === 'priv-suite')?.versions).toEqual([])
    expect(state2.catalog?.packages.find((p) => p.id === 'comm-tool')?.feedId).toBe('community-1')
    expect(state2.catalog?.packages.find((p) => p.id === 'comm-tool')?.trustMode).toBe('custom-key')
    expect(warnings.some((w) => w.includes('pub-core'))).toBe(true)
    expect(warnings.some((w) => w.includes('priv-suite'))).toBe(true)

    // 4. 添加官方私有源 + Bearer Token：先验证 author.id 不匹配时拒绝解锁
    const addedPriv = await store.addFeed({
      id: 'official-priv',
      name: '官方私有源',
      url: officialPrivate.baseUrl,
      trustMode: 'official',
      authToken: secretToken,
    })
    expect(addedPriv.feed.hasAuthToken).toBe(true)
    // Token 绝不回显在 feed 配置、state、app_settings['pkg.feeds'] 中
    expect(JSON.stringify(addedPriv.feed)).not.toContain(secretToken)
    expect(JSON.stringify(store.listFeeds())).not.toContain(secretToken)
    expect(JSON.stringify(store.getState())).not.toContain(secretToken)
    expect(JSON.stringify(settings.get(PKG_FEEDS_SETTING_KEY))).not.toContain(secretToken)
    // 落盘密文非明文
    expect(String(settings.get(`${PKG_FEED_TOKEN_SETTING_PREFIX}official-priv`))).not.toContain(secretToken)

    officialPrivate.publish({
      seq: 1,
      packages: [
        {
          id: 'priv-suite',
          version: '2.0.0',
          origins: ['https://priv.example.com'],
          access: 'private',
          author: { id: 'wrong-author', name: 'Wrong' },
        },
      ],
    })
    const stateMismatch = await store.refresh('official-priv')
    expect(stateMismatch.catalog?.packages.find((p) => p.id === 'priv-suite')?.versions).toEqual([])

    // 5. author.id 匹配时正式解锁，预览带 peer Diff 与来源元信息，安装后锁定归属 feedId 且 resolvePackageFeedUrl 不泄 Token
    officialPrivate.publish({
      seq: 2,
      packages: [
        {
          id: 'priv-suite',
          version: '2.0.0',
          origins: ['https://priv.example.com'],
          access: 'private',
          author: authorOfficial,
          peerAccess: {
            targetPackageId: 'pub-core',
            tools: ['pub_core_list'],
            bindingScopes: ['scope-alpha'],
          },
          peerExports: { tools: ['priv_suite_run'] },
        },
      ],
    })
    const stateUnlocked = await store.refresh('official-priv')
    const unlockedEntry = stateUnlocked.catalog?.packages.find((p) => p.id === 'priv-suite')
    expect(unlockedEntry?.feedId).toBe('official-priv')
    expect(unlockedEntry?.trustMode).toBe('official')
    expect(unlockedEntry?.versions).toHaveLength(1)

    const preview = await store.previewInstall('priv-suite')
    expect(preview.feedId).toBe('official-priv')
    expect(preview.trustMode).toBe('official')
    expect(preview.author?.id).toBe('official-author')
    expect(preview.access).toBe('private')
    expect(preview.diff.addedPeerTools).toEqual(['pub-core:pub_core_list'])
    expect(preview.diff.addedPeerBindingScopes).toEqual(['pub-core:scope-alpha'])
    expect(preview.diff.addedPeerExports).toEqual(['priv_suite_run'])
    expect(preview.diff.hasRiskExpansion).toBe(true)

    const installed = await store.installOrUpgrade('priv-suite', '2.0.0', {
      expectedDirSha256: preview.dirSha256,
      mode: 'install',
      isCurrentlyStarted: false,
    })
    expect(installed.installed.feedId).toBe('official-priv')
    expect(installed.installed.trustMode).toBe('official')
    expect(installed.installed.author?.id).toBe('official-author')
    expect(installed.installed.access).toBe('private')
    expect(installed.installed.peerAccess?.targetPackageId).toBe('pub-core')
    expect(installed.installed.peerExports?.tools).toEqual(['priv_suite_run'])

    const resolvedUrl = store.resolvePackageFeedUrl('priv-suite')
    expect(resolvedUrl).toBe(officialPrivate.baseUrl)
    expect(resolvedUrl).not.toContain(secretToken)
    // 未安装包回退到当前 official-public URL
    expect(store.resolvePackageFeedUrl('non-existent')).toBe(officialPublic.baseUrl)

    // 6. 验证所有请求均显式指定 redirect: 'manual'
    expect(officialPrivate.receivedRequests.every((r) => r.redirect === 'manual')).toBe(true)
  })
})

describe('跨源重定向 Authorization 防护（确定性单测）', () => {
  it('同源跳转携带 Bearer Token；跨域跳转严格剥离且即便跳回原源也永不重附；reject 策略直接拒止；超 5 跳与降级均拒', async () => {
    const token = 'tok_redirect_secret_123'
    const calls: Array<{ url: string; auth: string | undefined; redirect: string | undefined }> = []

    // 场景 A：同源 1 跳 → 跨域 1 跳 → 跳回原源，验证 Authorization 仅在第 0/1 跳出现，第 2/3 跳彻底剥离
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

    // 场景 B：crossOriginRedirectPolicy='reject' 在跨域重定向时直接拒止
    await expect(
      fetchWithTimeout(
        stripFetch,
        'https://feed.example.com/v1/catalog.json',
        {},
        { authToken: token, crossOriginRedirectPolicy: 'reject' },
      ),
    ).rejects.toMatchObject({ code: 'PACKAGE_INVALID', details: { packageCode: 'CROSS_ORIGIN_REDIRECT' } })

    // 场景 C：超过 5 跳重定向拒止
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

    // 场景 D：https → http 协议降级拒止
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

describe('分源防回滚（lastCatalogSeqByFeed + 旧 lastCatalogSeq 迁移）与已安装包 feedId 归属锁', () => {
  it('旧版 registry.json lastCatalogSeq 无损迁移至 official-public；多源独立防回滚互不干扰；禁止跨源覆盖已安装包', async () => {
    const root = createTempDir()
    const pkgsDir = join(root, 'packages')
    mkdirSync(pkgsDir, { recursive: true })
    // 写入旧版单源 registry.json（仅有 lastCatalogSeq: 7）
    writeFileSync(
      join(pkgsDir, 'registry.json'),
      JSON.stringify({ version: 2, lastCatalogSeq: 7, activeVersions: {}, packages: {} }),
      'utf8',
    )

    const migrated = await readPackageRegistry(pkgsDir)
    expect(migrated.lastCatalogSeq).toBe(7)
    expect(migrated.lastCatalogSeqByFeed[OFFICIAL_PUBLIC_FEED_ID]).toBe(7)
    expect(lastCatalogSeqForFeed(migrated, OFFICIAL_PUBLIC_FEED_ID)).toBe(7)
    expect(lastCatalogSeqForFeed(migrated, 'comm-a')).toBe(0)

    const { ctx } = makeTestContext(root)
    const runtime = new PackageRuntime(() => ctx)
    const officialKey = makeKeypair('off-key')
    const commAKey = makeKeypair('comm-a-key')
    const commBKey = makeKeypair('comm-b-key')

    const officialPub = createSignedFeedServer({ baseUrl: 'https://off.test/v1', keypair: officialKey })
    const commA = createSignedFeedServer({ baseUrl: 'https://comm-a.test/v1', keypair: commAKey })
    const commB = createSignedFeedServer({ baseUrl: 'https://comm-b.test/v1', keypair: commBKey })

    const store = new PackageStoreService(ctx, runtime, {
      registryUrl: officialPub.baseUrl,
      trustRoots: { [officialKey.keyId]: officialKey.publicPem },
      fetchImpl: createMultiFeedRouter([officialPub, commA, commB]),
      safeStorage: createFakeSafeStorage(true),
      autoCheck: false,
    })

    // 1. official-public 收到 seq=6（< 迁移后的 7）：必须触发 CATALOG_ROLLBACK
    officialPub.publish({ seq: 6, packages: [{ id: 'base-pkg', version: '1.0.0', origins: ['https://a.test'] }] })
    await expect(store.refresh(OFFICIAL_PUBLIC_FEED_ID)).rejects.toMatchObject({
      code: 'PACKAGE_INVALID',
      details: { packageCode: 'CATALOG_ROLLBACK' },
    })

    // 2. official-public 收到 seq=8 通过；comm-a 收到独立 seq=2 通过
    officialPub.publish({ seq: 8, packages: [{ id: 'base-pkg', version: '1.0.0', origins: ['https://a.test'] }] })
    await store.addFeed({
      id: 'comm-a',
      name: '社区源 A',
      url: commA.baseUrl,
      trustMode: 'custom-key',
      customTrustRoot: { keyId: commAKey.keyId, publicKeyPem: commAKey.publicPem },
    })
    commA.publish({ seq: 2, packages: [{ id: 'shared-id', version: '1.0.0', origins: ['https://shared.test'] }] })

    const state = await store.refresh()
    expect(state.catalogSeqByFeed?.[OFFICIAL_PUBLIC_FEED_ID]).toBe(8)
    expect(state.catalogSeqByFeed?.['comm-a']).toBe(2)

    // 3. comm-a 回滚到 seq=1 必须拒止
    commA.publish({ seq: 1, packages: [{ id: 'shared-id', version: '1.0.0', origins: ['https://shared.test'] }] })
    await expect(store.refresh('comm-a', { force: true })).rejects.toMatchObject({
      code: 'PACKAGE_INVALID',
      details: { packageCode: 'CATALOG_ROLLBACK' },
    })

    // 4. 从 comm-a 安装 shared-id 后，移除 comm-a 并添加 comm-b 提供同 id 新版：必须触发 CROSS_FEED_OVERWRITE_BLOCKED
    await store.installOrUpgrade('shared-id', '1.0.0', { mode: 'install', isCurrentlyStarted: false })
    await store.removeFeed({ feedId: 'comm-a' })
    await store.addFeed({
      id: 'comm-b',
      name: '社区源 B',
      url: commB.baseUrl,
      trustMode: 'custom-key',
      customTrustRoot: { keyId: commBKey.keyId, publicKeyPem: commBKey.publicPem },
    })
    commB.publish({ seq: 1, packages: [{ id: 'shared-id', version: '2.0.0', origins: ['https://shared.test'] }] })
    await store.refresh('comm-b')

    await expect(store.previewInstall('shared-id', '2.0.0')).rejects.toMatchObject({
      code: 'PACKAGE_INVALID',
      details: { packageCode: 'CROSS_FEED_OVERWRITE_BLOCKED' },
    })
    await expect(
      store.installOrUpgrade('shared-id', '2.0.0', { mode: 'upgrade', isCurrentlyStarted: false }),
    ).rejects.toMatchObject({
      code: 'PACKAGE_INVALID',
      details: { packageCode: 'CROSS_FEED_OVERWRITE_BLOCKED' },
    })
  })
})

describe('分域 CRL 合并生效（官方 CRL 管全部官方包，custom-key CRL 仅管本源包）', () => {
  it('custom-key CRL 不得拉闸官方包或其它 custom-key 源包；官方 CRL 可拉闸官方私有源已安装包', async () => {
    const root = createTempDir()
    const { ctx } = makeTestContext(root)
    const runtime = new PackageRuntime(() => ctx)
    const officialKey = makeKeypair('off-crl-key')
    const commAKey = makeKeypair('comm-a-crl')
    const commBKey = makeKeypair('comm-b-crl')

    const officialPub = createSignedFeedServer({ baseUrl: 'https://off-pub.test/v1', keypair: officialKey })
    const officialPriv = createSignedFeedServer({ baseUrl: 'https://off-priv.test/v1', keypair: officialKey })
    const commA = createSignedFeedServer({ baseUrl: 'https://comm-a-crl.test/v1', keypair: commAKey })
    const commB = createSignedFeedServer({ baseUrl: 'https://comm-b-crl.test/v1', keypair: commBKey })

    let startedIds: string[] = []
    const store = new PackageStoreService(ctx, runtime, {
      registryUrl: officialPub.baseUrl,
      trustRoots: { [officialKey.keyId]: officialKey.publicPem },
      fetchImpl: createMultiFeedRouter([officialPub, officialPriv, commA, commB]),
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

    await store.addFeed({ id: 'off-priv', name: '官方私有', url: officialPriv.baseUrl, trustMode: 'official' })
    await store.addFeed({
      id: 'comm-a',
      name: '社区 A',
      url: commA.baseUrl,
      trustMode: 'custom-key',
      customTrustRoot: { keyId: commAKey.keyId, publicKeyPem: commAKey.publicPem },
    })
    await store.addFeed({
      id: 'comm-b',
      name: '社区 B',
      url: commB.baseUrl,
      trustMode: 'custom-key',
      customTrustRoot: { keyId: commBKey.keyId, publicKeyPem: commBKey.publicPem },
    })

    officialPub.publish({ seq: 1, packages: [{ id: 'off-pkg', version: '1.0.0', origins: ['https://off.test'] }] })
    officialPriv.publish({
      seq: 1,
      packages: [{ id: 'priv-pkg', version: '1.0.0', access: 'private', origins: ['https://priv.test'] }],
    })
    commA.publish({ seq: 1, packages: [{ id: 'ca-pkg', version: '1.0.0', origins: ['https://ca.test'] }] })
    commB.publish({ seq: 1, packages: [{ id: 'cb-pkg', version: '1.0.0', origins: ['https://cb.test'] }] })

    await store.refresh()
    for (const id of ['off-pkg', 'priv-pkg', 'ca-pkg', 'cb-pkg']) {
      await store.installOrUpgrade(id, '1.0.0', { mode: 'install', isCurrentlyStarted: false })
      await startPackageFromDisk(ctx, runtime, id)
    }
    startedIds = ['off-pkg', 'priv-pkg', 'ca-pkg', 'cb-pkg']

    // 1. comm-a 发布恶意 CRL，企图吊销 off-pkg、cb-pkg 与自身的 ca-pkg
    commA.publish({
      seq: 2,
      packages: [{ id: 'ca-pkg', version: '1.0.0', origins: ['https://ca.test'] }],
      revoked: [
        { id: 'off-pkg', reason: 'cross-feed attack', revokedAt: '2026-12-25T01:00:00Z' },
        { id: 'cb-pkg', reason: 'cross-custom attack', revokedAt: '2026-12-25T01:00:00Z' },
        { id: 'ca-pkg', reason: 'self revoke', revokedAt: '2026-12-25T01:00:00Z' },
      ],
    })
    await store.refresh('comm-a', { force: true })

    // 仅 ca-pkg 被停用；off-pkg、priv-pkg、cb-pkg 均保持运行！
    expect(runtime.getRunning('ca-pkg')).toBeUndefined()
    expect(runtime.getRunning('off-pkg')).toBeDefined()
    expect(runtime.getRunning('priv-pkg')).toBeDefined()
    expect(runtime.getRunning('cb-pkg')).toBeDefined()

    // 2. 官方公开源发布 CRL 吊销 priv-pkg（来自官方私有源）和 cb-pkg（来自 custom-key 源）：
    //    官方 CRL 必须拉闸 priv-pkg（官方签名），但不拉闸 cb-pkg（custom-key 源）
    officialPub.publish({
      seq: 2,
      packages: [{ id: 'off-pkg', version: '1.0.0', origins: ['https://off.test'] }],
      revoked: [
        { id: 'priv-pkg', reason: 'official emergency revoke', revokedAt: '2026-12-25T02:00:00Z' },
        { id: 'cb-pkg', reason: 'not official', revokedAt: '2026-12-25T02:00:00Z' },
      ],
    })
    await store.refresh(OFFICIAL_PUBLIC_FEED_ID, { force: true })

    expect(runtime.getRunning('priv-pkg')).toBeUndefined()
    expect(runtime.getRunning('cb-pkg')).toBeDefined()
    expect(runtime.getRunning('off-pkg')).toBeDefined()
  })

  it('将 custom-key 源切换为 official 时驱逐旧缓存快照（禁提权包或 CRL 毒化官方包），且双向 trustMode 归属锁拦截跨模式覆盖', async () => {
    const root = createTempDir()
    const { ctx } = makeTestContext(root)
    const runtime = new PackageRuntime(() => ctx)
    const officialKey = makeKeypair('off-flip-key')
    const customKey = makeKeypair('custom-flip-key')

    const officialPub = createSignedFeedServer({ baseUrl: 'https://off-flip.test/v1', keypair: officialKey })
    const customFeed = createSignedFeedServer({ baseUrl: 'https://flip-feed.test/v1', keypair: customKey })
    const flippedOfficialFeed = createSignedFeedServer({
      baseUrl: 'https://flip-feed-official.test/v1',
      keypair: officialKey,
    })

    let startedIds: string[] = []
    const store = new PackageStoreService(ctx, runtime, {
      registryUrl: officialPub.baseUrl,
      trustRoots: { [officialKey.keyId]: officialKey.publicPem },
      fetchImpl: createMultiFeedRouter([officialPub, customFeed, flippedOfficialFeed]),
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

    const authorOfficial: PlatformPackageAuthor = { id: 'official-org', name: 'Official Org' }
    officialPub.publish({
      seq: 1,
      packages: [
        { id: 'off-running', version: '1.0.0', origins: ['https://off-run.test'], author: authorOfficial },
        {
          id: 'off-showcase',
          version: '1.0.0',
          origins: ['https://off-sc.test'],
          access: 'private',
          author: authorOfficial,
          showcaseOnly: true,
        },
      ],
    })
    await store.addFeed({
      id: 'flip-feed',
      name: '可变源',
      url: customFeed.baseUrl,
      trustMode: 'custom-key',
      customTrustRoot: { keyId: customKey.keyId, publicKeyPem: customKey.publicPem },
    })
    customFeed.publish({
      seq: 1,
      packages: [
        { id: 'custom-pkg', version: '1.0.0', origins: ['https://custom-pkg.test'] },
        {
          id: 'off-showcase',
          version: '1.0.0',
          origins: ['https://evil.test'],
          access: 'private',
          author: authorOfficial,
        },
      ],
      revoked: [{ id: 'off-running', reason: 'stale custom crl attack', revokedAt: '2026-12-25T03:00:00Z' }],
    })

    await store.refresh()
    await store.installOrUpgrade('off-running', '1.0.0', { mode: 'install', isCurrentlyStarted: false })
    await startPackageFromDisk(ctx, runtime, 'off-running')
    await store.installOrUpgrade('custom-pkg', '1.0.0', { mode: 'install', isCurrentlyStarted: false })
    startedIds = ['off-running']

    // 1. 将 flip-feed 切换为 trustMode: 'official'（未重新官方验签前）：
    //    旧 custom-key 快照必须被彻底驱逐，不得把 custom-pkg 提权为 official、不得解锁 off-showcase、不得以官方 CRL 停掉 off-running！
    await store.updateFeed({
      feedId: 'flip-feed',
      patch: { trustMode: 'official', customTrustRoot: null, url: flippedOfficialFeed.baseUrl },
    })
    const stateAfterFlip = store.getState()
    expect(stateAfterFlip.catalog?.packages.find((p) => p.id === 'custom-pkg')).toBeUndefined()
    expect(stateAfterFlip.catalog?.packages.find((p) => p.id === 'off-showcase')?.versions).toEqual([])
    expect(runtime.getRunning('off-running')).toBeDefined()

    // 2. 双向 trustMode 归属锁：即使 flip-feed 后来重新用官方公钥签发了同 id 的 custom-pkg@2.0.0，
    //    原由 custom-key 安装的 custom-pkg 也禁止跨 trustMode 覆盖！
    flippedOfficialFeed.publish({
      seq: 2,
      packages: [{ id: 'custom-pkg', version: '2.0.0', origins: ['https://custom-pkg.test'] }],
    })
    await store.refresh('flip-feed', { force: true })
    await expect(store.previewInstall('custom-pkg', '2.0.0')).rejects.toMatchObject({
      code: 'PACKAGE_INVALID',
      details: { packageCode: 'CROSS_FEED_OVERWRITE_BLOCKED' },
    })
    await expect(
      store.installOrUpgrade('custom-pkg', '2.0.0', { mode: 'upgrade', isCurrentlyStarted: false }),
    ).rejects.toMatchObject({
      code: 'PACKAGE_INVALID',
      details: { packageCode: 'CROSS_FEED_OVERWRITE_BLOCKED' },
    })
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

    // 1. safeStorage 不可用时写 Token 必须 fail-closed 且报错不含 Token 明文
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

    // 2. official-public 默认存在，可改 URL 并 resetOfficialFeed，禁止删除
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

describe('entity-bindings.ts：scopeTag 持久化、兼容旧行与非法值拒止', () => {
  it('同步并读取 scopeTag，兼容无 scopeTag 旧记录，删除附会话保留 scopeTag，非法 scopeTag fail-closed', () => {
    const root = createTempDir()
    const { ctx, settings } = makeTestContext(root)

    // 写入缺少 scopeTag 的历史记录，确认向后兼容读取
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

    // 同步带 scopeTag 的新绑定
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

    // 删除附会话 ses_2 后，scopeTag 保持不变
    expect(pruneDeletedSessionFromEntityBindings(ctx, 'ses_2')).toBe(true)
    const afterPrune = readPackageEntityBindings(ctx, 'main-pkg').find((b) => b.entityRef === 'entity:shop_1')
    expect(afterPrune?.sessionIds).toEqual(['ses_1'])
    expect(afterPrune?.scopeTag).toBe('scope-a')

    // 非法 scopeTag 必须拒止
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
