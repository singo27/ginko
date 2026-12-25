/**
 * `scripts/pkg-tool.mjs` 与 `apps/store-web/` 单元测试：
 * 1) `author` / `access` 契约校验与透传至 `catalog.json`；
 * 2) `--showcase-src <dir>` 生成 `access: 'private'`、`versions: []` 橱窗条目且零 `.gpkg` 产物泄漏；
 * 3) `verify-registry` 对公开 + 橱窗混合目录验签通过，并对公开空版本、橱窗残留 `.gpkg` 或哈希篡改 fail-closed；
 * 4) 确定性签名（`catalog.json` / `catalog.json.sig`）与 `--no-runtimes` / `--seq` 向后兼容；
 * 5) `apps/store-web/store.js` 作者展示、XSS/危险协议防护、私有橱窗卡片与详情弹窗行为。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PKG_TOOL_PATH = join(ROOT, 'scripts/pkg-tool.mjs')
const STORE_WEB_DIR = join(ROOT, 'apps/store-web')

const requireFromDesktop = createRequire(join(ROOT, 'apps/desktop/package.json'))
const { Window: HappyDomWindow } = requireFromDesktop('happy-dom')

const tempDirs = []

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function createKeyPairFiles(dir) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const keyFile = join(dir, 'private.pem')
  const pubFile = join(dir, 'public.pem')
  writeFileSync(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }).toString())
  writeFileSync(pubFile, publicKey.export({ type: 'spki', format: 'pem' }).toString())
  return { keyFile, pubFile }
}

function writePackageFixture(baseDir, opts) {
  const dir = join(baseDir, `${opts.id}@${opts.version}`)
  mkdirSync(dir, { recursive: true })
  const lines = [`id: ${opts.id}`, `version: ${opts.version}`, 'sdk: 1', 'kind: platform']
  if (opts.access !== undefined) {
    lines.push(`access: ${opts.access}`)
  }
  if (opts.author !== undefined) {
    lines.push('author:')
    for (const [k, v] of Object.entries(opts.author)) {
      lines.push(`  ${k}: ${JSON.stringify(v)}`)
    }
  }
  lines.push(
    'display:',
    `  name: ${JSON.stringify(opts.name ?? `${opts.id} 工作台`)}`,
    `  shortBadge: ${JSON.stringify(opts.shortBadge ?? '示例')}`,
    `  accent: ${opts.accent ?? 'indigo'}`,
    `  description: ${JSON.stringify(opts.description ?? `${opts.id} 扩展说明`)}`,
    `  category: ${opts.category ?? 'tools'}`,
    '  portals:',
    `    - name: 控制台`,
    `      desc: 管理入口`,
    `      url: https://${opts.id}.example.com/console`,
    'origins:',
    `  - https://${opts.id}.example.com`,
  )
  if (opts.permissions && opts.permissions.length > 0) {
    lines.push('permissions:')
    for (const perm of opts.permissions) {
      lines.push(`  - ${perm}`)
    }
  }
  lines.push(
    'components:',
    `  - id: ${opts.id}.platform`,
    '    kind: platform',
    '    activation: required',
    `    provides: [platform:${opts.id}]`,
  )
  writeFileSync(join(dir, 'package.yaml'), `${lines.join('\n')}\n`, 'utf8')
  if (opts.hasAdapterJs) {
    writeFileSync(join(dir, 'adapter.js'), 'module.exports = {}\n', 'utf8')
  }
  return dir
}

function runPkgTool(args) {
  return execFileSync(process.execPath, [PKG_TOOL_PATH, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

describe('scripts/pkg-tool.mjs: author/access 透传与 --showcase-src 橱窗模式', () => {
  it('build-registry 透传 author 与 access（缺省 public），并在 --showcase-src 下零 .gpkg 生成私有橱窗', () => {
    const workDir = makeTempDir('ginko-pkg-tool-showcase-')
    const { keyFile, pubFile } = createKeyPairFiles(workDir)
    const publicSrc = join(workDir, 'public-pkgs')
    const showcaseSrc = join(workDir, 'showcase-pkgs')
    const outDir = join(workDir, 'registry-out')

    writePackageFixture(publicSrc, {
      id: 'alpha',
      version: '1.0.0',
      author: {
        id: 'ginko-team',
        name: 'Ginko 官方',
        contact: 'support@example.com',
        url: 'https://ginko.example.com',
      },
      permissions: ['nav'],
    })

    // 同一橱窗包存在多版本时自动取最高 semver 作为展示 latest
    writePackageFixture(showcaseSrc, {
      id: 'beta-private',
      version: '1.0.0',
      access: 'private',
      author: {
        id: 'acme-labs',
        name: 'Acme Labs',
        contact: 'mailto:sales@acme.example.com',
        url: 'https://acme.example.com/plugins',
      },
      permissions: ['dom'],
    })
    writePackageFixture(showcaseSrc, {
      id: 'beta-private',
      version: '2.1.0',
      access: 'private',
      author: {
        id: 'acme-labs',
        name: 'Acme Labs',
        contact: 'mailto:sales@acme.example.com',
        url: 'https://acme.example.com/plugins',
      },
      permissions: ['nav', 'dom'],
      hasAdapterJs: true,
    })

    const publishedAt = '2026-12-25T08:00:00.000Z'
    const buildOut = runPkgTool([
      'build-registry',
      '--src',
      publicSrc,
      '--showcase-src',
      showcaseSrc,
      '--out',
      outDir,
      '--key',
      keyFile,
      '--key-id',
      'test-key',
      '--seq',
      '5',
      '--published-at',
      publishedAt,
      '--no-plugin-assets',
    ])
    assert.match(buildOut, /packaged=1, showcase=1, seq=5/)

    const catalog = JSON.parse(readFileSync(join(outDir, 'catalog.json'), 'utf8'))
    assert.equal(catalog.seq, 5)
    assert.equal(catalog.packages.length, 2)

    const alpha = catalog.packages.find((p) => p.id === 'alpha')
    assert.ok(alpha)
    assert.equal(alpha.access, 'public')
    assert.deepEqual(alpha.author, {
      id: 'ginko-team',
      name: 'Ginko 官方',
      contact: 'support@example.com',
      url: 'https://ginko.example.com',
    })
    assert.equal(alpha.versions.length, 1)
    assert.equal(existsSync(join(outDir, alpha.versions[0].artifactUrl)), true)

    const beta = catalog.packages.find((p) => p.id === 'beta-private')
    assert.ok(beta)
    assert.equal(beta.access, 'private')
    assert.equal(beta.latest, '2.1.0')
    assert.deepEqual(beta.versions, [])
    assert.deepEqual(beta.author, {
      id: 'acme-labs',
      name: 'Acme Labs',
      contact: 'mailto:sales@acme.example.com',
      url: 'https://acme.example.com/plugins',
    })
    assert.deepEqual(beta.summary, {
      origins: ['https://beta-private.example.com'],
      permissions: ['nav', 'dom'],
      downloadHosts: [],
      writeActions: [],
      hasAdapterJs: true,
    })
    assert.equal('artifactUrl' in beta, false)
    assert.equal('metaUrl' in beta, false)
    // 橱窗包绝不输出 packages/<id>/ 目录或任何 .gpkg / .meta.json
    assert.equal(existsSync(join(outDir, 'packages', 'beta-private')), false)

    // verify-registry 对混合公开 + 橱窗目录通过验签
    const verifyOut = runPkgTool(['verify-registry', '--dir', outDir, '--pub', pubFile])
    assert.match(verifyOut, /verify-registry: ok/)
    assert.match(verifyOut, /已验签 1 个版本，showcase=1/)

    // 确定性签名：相同 --published-at 重复构建产物字节完全一致
    const outDir2 = join(workDir, 'registry-out-2')
    runPkgTool([
      'build-registry',
      '--src',
      publicSrc,
      '--showcase-src',
      showcaseSrc,
      '--out',
      outDir2,
      '--key',
      keyFile,
      '--key-id',
      'test-key',
      '--seq',
      '5',
      '--published-at',
      publishedAt,
      '--no-plugin-assets',
    ])
    assert.deepEqual(readFileSync(join(outDir, 'catalog.json')), readFileSync(join(outDir2, 'catalog.json')))
    assert.deepEqual(readFileSync(join(outDir, 'catalog.json.sig')), readFileSync(join(outDir2, 'catalog.json.sig')))
  })

  it('私有源直接打包 --src 中 access=private 包，保留真实版本与 .gpkg 且通过 verify-registry', () => {
    const workDir = makeTempDir('ginko-pkg-tool-private-feed-')
    const { keyFile, pubFile } = createKeyPairFiles(workDir)
    const privateSrc = join(workDir, 'private-pkgs')
    const outDir = join(workDir, 'private-registry')

    writePackageFixture(privateSrc, {
      id: 'gamma-priv',
      version: '1.2.3',
      access: 'private',
      author: { id: 'acme-labs', name: 'Acme Labs' },
    })

    runPkgTool([
      'build-registry',
      '--src',
      privateSrc,
      '--out',
      outDir,
      '--key',
      keyFile,
      '--seq',
      '1',
      '--no-plugin-assets',
    ])
    const catalog = JSON.parse(readFileSync(join(outDir, 'catalog.json'), 'utf8'))
    assert.equal(catalog.packages[0].access, 'private')
    assert.equal(catalog.packages[0].versions.length, 1)
    assert.equal(existsSync(join(outDir, catalog.packages[0].versions[0].artifactUrl)), true)

    const verifyOut = runPkgTool(['verify-registry', '--dir', outDir, '--pub', pubFile])
    assert.match(verifyOut, /verify-registry: ok/)
    assert.match(verifyOut, /已验签 1 个版本，showcase=0/)
  })

  it('向后兼容 --no-runtimes：跳过复制 plugins/<id>/dist/runtimes 但仍合并其他产物', () => {
    const workDir = makeTempDir('ginko-pkg-tool-no-runtimes-')
    const { keyFile } = createKeyPairFiles(workDir)
    const srcRoot = join(workDir, 'pkgs')
    const pluginsRoot = join(workDir, 'plugins')
    const outDir = join(workDir, 'out')

    writePackageFixture(srcRoot, { id: 'delta', version: '1.0.0' })
    mkdirSync(join(pluginsRoot, 'delta/dist/runtimes'), { recursive: true })
    writeFileSync(join(pluginsRoot, 'delta/dist/runtimes/runtime-bin.tar.gz'), 'dummy-runtime')

    runPkgTool([
      'build-registry',
      '--src',
      srcRoot,
      '--plugins-dir',
      pluginsRoot,
      '--out',
      outDir,
      '--key',
      keyFile,
      '--no-runtimes',
    ])
    assert.equal(existsSync(join(outDir, 'runtimes')), false)
  })

  it('非法 author / access / id 冲突均 fail-closed 拒绝构建', () => {
    const workDir = makeTempDir('ginko-pkg-tool-invalid-')
    const { keyFile } = createKeyPairFiles(workDir)

    // 1) 非法 author.url 协议（javascript:）
    const badUrlSrc = join(workDir, 'bad-url')
    writePackageFixture(badUrlSrc, {
      id: 'badurl',
      version: '1.0.0',
      author: { id: 'org-a', name: 'Org A', url: 'javascript:alert(1)' },
    })
    assert.throws(() => {
      runPkgTool(['build-registry', '--src', badUrlSrc, '--out', join(workDir, 'o1'), '--key', keyFile])
    }, /author\.url/)

    // 2) 非法 access 枚举
    const badAccessSrc = join(workDir, 'bad-access')
    writePackageFixture(badAccessSrc, {
      id: 'badaccess',
      version: '1.0.0',
      access: 'internal',
    })
    assert.throws(() => {
      runPkgTool(['build-registry', '--src', badAccessSrc, '--out', join(workDir, 'o2'), '--key', keyFile])
    }, /access/)

    // 3) author 含未知字段
    const badAuthorFieldSrc = join(workDir, 'bad-author-field')
    writePackageFixture(badAuthorFieldSrc, {
      id: 'badfield',
      version: '1.0.0',
      author: { id: 'org-a', name: 'Org A', extra: 'nope' },
    })
    assert.throws(() => {
      runPkgTool(['build-registry', '--src', badAuthorFieldSrc, '--out', join(workDir, 'o3'), '--key', keyFile])
    }, /未知字段/)

    // 4) --src 与 --showcase-src 包 id 冲突
    const okSrc = join(workDir, 'ok-src')
    const dupShowcase = join(workDir, 'dup-showcase')
    writePackageFixture(okSrc, { id: 'dup', version: '1.0.0' })
    writePackageFixture(dupShowcase, { id: 'dup', version: '1.0.0', access: 'private' })
    assert.throws(() => {
      runPkgTool([
        'build-registry',
        '--src',
        okSrc,
        '--showcase-src',
        dupShowcase,
        '--out',
        join(workDir, 'o4'),
        '--key',
        keyFile,
      ])
    }, /冲突/)
  })

  it('verify-registry 拒绝公开空版本包、橱窗残留 .gpkg 以及被篡改的 .gpkg 哈希', () => {
    const workDir = makeTempDir('ginko-pkg-tool-verify-fail-')
    const { keyFile, pubFile } = createKeyPairFiles(workDir)
    const privateKey = createPrivateKey(readFileSync(keyFile, 'utf8'))
    const publicSrc = join(workDir, 'pub')
    const showcaseSrc = join(workDir, 'show')
    const outDir = join(workDir, 'reg')

    writePackageFixture(publicSrc, { id: 'pubpkg', version: '1.0.0' })
    writePackageFixture(showcaseSrc, { id: 'showpkg', version: '1.0.0', access: 'private' })
    runPkgTool([
      'build-registry',
      '--src',
      publicSrc,
      '--showcase-src',
      showcaseSrc,
      '--out',
      outDir,
      '--key',
      keyFile,
      '--no-plugin-assets',
    ])

    // Case 1: 橱窗包目录下若泄漏 .gpkg，verify-registry 应 fail-closed
    const leakedDir = join(outDir, 'packages', 'showpkg')
    mkdirSync(leakedDir, { recursive: true })
    writeFileSync(join(leakedDir, 'showpkg@1.0.0.gpkg'), 'leaked-bytes')
    assert.throws(() => {
      runPkgTool(['verify-registry', '--dir', outDir, '--pub', pubFile])
    }, /禁止存在打包产物/)
    rmSync(leakedDir, { recursive: true, force: true })

    // Case 2: 公开包版本缺失或被篡改 .gpkg，verify-registry 应失败
    const artifactPath = join(outDir, 'packages', 'pubpkg', 'pubpkg@1.0.0.gpkg')
    const origBytes = readFileSync(artifactPath)
    writeFileSync(artifactPath, Buffer.from('corrupted'))
    assert.throws(() => {
      runPkgTool(['verify-registry', '--dir', outDir, '--pub', pubFile])
    }, /archiveSha256 不匹配/)
    writeFileSync(artifactPath, origBytes)

    // Case 3: 即使重新签名，access='public' 且 versions=[] 也必须被 verify-registry 拒绝
    const catalogPath = join(outDir, 'catalog.json')
    const catalog = JSON.parse(readFileSync(catalogPath, 'utf8'))
    catalog.packages.find((p) => p.id === 'pubpkg').versions = []
    const tamperedBytes = Buffer.from(`${JSON.stringify(catalog, null, 2)}\n`, 'utf8')
    writeFileSync(catalogPath, tamperedBytes)
    const sig = sign(null, tamperedBytes, privateKey).toString('base64')
    writeFileSync(
      join(outDir, 'catalog.json.sig'),
      `${JSON.stringify({ algorithm: 'ed25519', keyId: 'ginko-official-2026', signature: sig }, null, 2)}\n`,
      'utf8',
    )
    assert.throws(() => {
      runPkgTool(['verify-registry', '--dir', outDir, '--pub', pubFile])
    }, /versions 不能为空/)
  })
})

describe('apps/store-web/store.js: author 安全渲染与 private 橱窗卡片交互', () => {
  async function mountStoreWeb(fakeCatalog) {
    const win = new HappyDomWindow({ url: 'https://store.example.com/' })
    const html = readFileSync(join(STORE_WEB_DIR, 'index.html'), 'utf8')
    const bodyMatch = html.match(/<body>([\s\S]*?)<\/body>/)
    assert.ok(bodyMatch)
    win.document.body.innerHTML = bodyMatch[1].replace(/<script[\s\S]*?<\/script>/g, '')

    const fetchMock = async () => ({
      ok: true,
      status: 200,
      json: async () => fakeCatalog,
    })

    const storeJs = readFileSync(join(STORE_WEB_DIR, 'store.js'), 'utf8')
    const runner = new Function('window', 'document', 'HTMLElement', 'URL', 'URLSearchParams', 'fetch', storeJs)
    runner(win, win.document, win.HTMLElement, URL, URLSearchParams, fetchMock)

    // 等待 loadCatalog 微任务完成
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 20))
    return win
  }

  it('正确渲染公开包、私有橱窗包（无直下链接）与作者安全外链，并阻断 XSS / 危险协议', async () => {
    const win = await mountStoreWeb({
      schemaVersion: 1,
      seq: 9,
      publishedAt: '2026-12-25T08:00:00.000Z',
      packages: [
        {
          id: 'public-ok',
          kind: 'platform',
          access: 'public',
          latest: '1.0.0',
          author: {
            id: 'official-team',
            name: 'Official <Team>',
            url: 'https://official.example.com',
            contact: 'support@official.example.com',
          },
          display: {
            name: '公开工作台',
            shortBadge: '公开',
            accent: 'indigo',
            description: '公开签名插件',
            category: 'tools',
            portals: [{ name: '控制台', desc: '说明', url: 'https://public-ok.example.com' }],
          },
          versions: [
            {
              version: '1.0.0',
              minAppVersion: '0.4.0',
              changelog: '首版发布',
              dirSha256: 'a'.repeat(64),
              summary: { origins: ['https://public-ok.example.com'], permissions: ['nav'] },
            },
          ],
        },
        {
          id: 'private-showcase',
          kind: 'platform',
          access: 'private',
          latest: '2.0.0',
          author: {
            id: 'partner-org',
            name: 'Partner <img src=x onerror=alert(1)>',
            url: 'javascript:alert(1)',
            contact: 'mailto:access@partner.example.com',
          },
          display: {
            name: '私有高级插件',
            shortBadge: '私有',
            accent: 'amber',
            description: '仅通过私有源分发',
            category: 'tools',
            portals: [{ name: '数据中心', desc: '受控入口', url: 'https://partner.example.com' }],
          },
          summary: { origins: ['https://partner.example.com'], permissions: ['dom'] },
          versions: [],
        },
        {
          id: 'private-no-contact',
          kind: 'platform',
          access: 'private',
          latest: '0.9.0',
          author: {
            id: 'quiet-org',
            name: 'Quiet Org',
            contact: '联系商务团队获取凭据',
          },
          display: {
            name: '纯文本联系私有包',
            shortBadge: '纯文',
            accent: 'slate',
            description: '无 URL 联系方式',
            category: 'tools',
            portals: [],
          },
          versions: [],
        },
      ],
    })

    const doc = win.document

    // 1) 公开包保持原有 ginko:// 安装链接与安全作者链接
    const publicCard = doc.querySelector('[data-package-id="public-ok"]')
    assert.ok(publicCard)
    const publicInstall = publicCard.querySelector('a.btn-primary')
    assert.ok(publicInstall)
    assert.equal(publicInstall.getAttribute('href'), 'ginko://pkg/install?id=public-ok&version=1.0.0')
    const publicAuthorLink = publicCard.querySelector('.card-author a')
    assert.ok(publicAuthorLink)
    assert.equal(publicAuthorLink.getAttribute('href'), 'https://official.example.com/')
    assert.equal(publicAuthorLink.textContent, 'Official <Team>')

    // 2) 私有橱窗包：展示私有橱窗徽章 + 联系获取引导，严禁 ginko:// 安装链接，且阻断 XSS 与 javascript: URL
    const showcaseCard = doc.querySelector('[data-package-id="private-showcase"]')
    assert.ok(showcaseCard)
    assert.ok(showcaseCard.querySelector('[data-access="private-showcase"]'))
    assert.ok(showcaseCard.querySelector('[data-showcase-guide="true"]'))
    assert.equal(showcaseCard.querySelector('a[href^="ginko://"]'), null)
    assert.equal(showcaseCard.querySelector('img'), null)
    assert.equal(showcaseCard.querySelector('script'), null)
    assert.equal(showcaseCard.querySelector('a[href^="javascript:"]'), null)
    // author.url 非法（javascript:）时不得生成 <a>，而 author.contact (mailto:) 合法应可点击
    assert.equal(showcaseCard.querySelector('.card-author a'), null)
    const showcaseContactAction = showcaseCard.querySelector('.card-actions a.btn')
    assert.ok(showcaseContactAction)
    assert.equal(showcaseContactAction.getAttribute('href'), 'mailto:access@partner.example.com')

    // 打开私有橱窗详情弹窗：同样不得出现 ginko:// 安装链接，并展示 permissions summary
    const detailBtn = showcaseCard.querySelector('[data-detail="private-showcase"]')
    detailBtn.click()
    const modal = doc.getElementById('detail-modal')
    assert.equal(modal.classList.contains('hidden'), false)
    const modalInstall = doc.getElementById('modal-install-link')
    assert.equal(modalInstall.getAttribute('href'), 'mailto:access@partner.example.com')
    assert.equal(doc.getElementById('modal-body').textContent.includes('https://partner.example.com'), true)
    assert.equal(doc.getElementById('modal-body').querySelector('img'), null)
    assert.equal(doc.getElementById('modal-body').querySelector('a[href^="javascript:"]'), null)

    // 3) 无外链联系方式的私有橱窗包：禁用按钮提示「需私有源解锁」
    const noContactCard = doc.querySelector('[data-package-id="private-no-contact"]')
    assert.ok(noContactCard)
    assert.equal(noContactCard.querySelector('a[href^="ginko://"]'), null)
    const disabledBtn = noContactCard.querySelector('.card-actions button[disabled]')
    assert.ok(disabledBtn)
    assert.equal(disabledBtn.textContent, '需私有源解锁')

    noContactCard.querySelector('[data-detail="private-no-contact"]').click()
    assert.equal(modalInstall.getAttribute('href'), null)
    assert.equal(modalInstall.getAttribute('aria-disabled'), 'true')
    assert.equal(modalInstall.textContent, '需私有源解锁')

    win.close()
  })
})
