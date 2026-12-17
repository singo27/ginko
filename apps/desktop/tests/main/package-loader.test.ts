/**
 * 平台包目录加载器（M2 D1 / P1）：安全树、稳定哈希、清单校验、目录名版本一致与坏包隔离。
 *
 * 纯 Node：临时目录 + js-yaml，不启动 Electron / Cordis。
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  computePackageDirectoryHash,
  loadPackageDirectory,
  PackageLoadError,
  parsePackageDirectoryName,
  scanPackageRoot,
} from '../../src/main/plugins/packages/loader'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ginko-package-loader-'))
  tempDirs.push(dir)
  return dir
}

function writeFile(root: string, relativePath: string, content: string): void {
  const filePath = join(root, relativePath)
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, content)
}

const VALID_MANIFEST = `id: alpha
version: 1.0.0
sdk: 1
kind: platform
origins:
  - https://compass.portal-alpha.com
dependencies:
  workspace: ^1
components:
  - id: compass.platform
    kind: platform
    activation: required
    provides:
      - platform:compass
`

function writePackage(root: string, manifest = VALID_MANIFEST): void {
  writeFile(root, 'package.yaml', manifest)
}

/** 建一个 `<id>@<version>` 包目录（loader 对目录名严格）。 */
function createPackageDir(id = 'alpha', version = '1.0.0', manifest = VALID_MANIFEST): string {
  const root = createTempDir()
  const dir = join(root, `${id}@${version}`)
  mkdirSync(dir, { recursive: true })
  writePackage(dir, manifest)
  return dir
}

async function expectLoadError(promise: Promise<unknown>, code: PackageLoadError['code']): Promise<void> {
  await expect(promise).rejects.toBeInstanceOf(PackageLoadError)
  await expect(promise).rejects.toMatchObject({ code })
}

describe('package loader', () => {
  it('同一目录多次哈希稳定，且是 64 位小写 hex', () => {
    const dir = createPackageDir()
    writeFile(dir, 'endpoints.yaml', 'endpoints: []\n')
    writeFile(dir, 'nested/readme.txt', 'hello')

    const first = computePackageDirectoryHash(dir)
    const second = computePackageDirectoryHash(dir)
    expect(first).toBe(second)
    expect(first).toMatch(/^[0-9a-f]{64}$/)
  })

  it('哈希与文件创建顺序无关，但内容或相对路径变化会改变哈希', () => {
    const left = createPackageDir()
    writeFile(left, 'a.txt', 'alpha')
    writeFile(left, 'nested/b.txt', 'beta')

    const right = createPackageDir()
    writeFile(right, 'nested/b.txt', 'beta')
    writeFile(right, 'a.txt', 'alpha')
    writePackage(right)

    expect(computePackageDirectoryHash(left)).toBe(computePackageDirectoryHash(right))

    const renamed = createPackageDir()
    writeFile(renamed, 'renamed.txt', 'alpha')
    writeFile(renamed, 'nested/b.txt', 'beta')
    expect(computePackageDirectoryHash(renamed)).not.toBe(computePackageDirectoryHash(left))

    writeFile(left, 'a.txt', 'alpha!')
    expect(computePackageDirectoryHash(left)).not.toBe(computePackageDirectoryHash(right))
  })

  it('加载合法包并返回清单与哈希；expectedHash 匹配时通过、不匹配时拒绝', async () => {
    const dir = createPackageDir()

    const loaded = await loadPackageDirectory(dir)
    expect(loaded.dir).toBe(dir)
    expect(loaded.manifest).toMatchObject({ id: 'alpha', version: '1.0.0' })
    expect(loaded.manifest.components).toHaveLength(1)
    expect(loaded.hash).toBe(computePackageDirectoryHash(dir))

    await expect(loadPackageDirectory(dir, loaded.hash)).resolves.toMatchObject({ hash: loaded.hash })
    await expectLoadError(loadPackageDirectory(dir, 'deadbeef'), 'HASH_MISMATCH')
  })

  it('篡改目录内容后 expectedHash 拒绝（I24 钉版哈希）', async () => {
    const dir = createPackageDir()
    const loaded = await loadPackageDirectory(dir)

    writeFile(dir, 'injected.js', 'console.log("tampered")')
    await expectLoadError(loadPackageDirectory(dir, loaded.hash), 'HASH_MISMATCH')
  })

  it('缺少 package.yaml 抛 MISSING_MANIFEST', async () => {
    const root = createTempDir()
    const dir = join(root, 'alpha@1.0.0')
    mkdirSync(dir, { recursive: true })
    await expectLoadError(loadPackageDirectory(dir), 'MISSING_MANIFEST')
  })

  it('非法 YAML 抛 INVALID_YAML', async () => {
    const dir = createPackageDir('alpha', '1.0.0', 'components: [\n')
    await expectLoadError(loadPackageDirectory(dir), 'INVALID_YAML')
  })

  it('清单校验失败抛 INVALID_MANIFEST 并带上图问题', async () => {
    const dir = createPackageDir(
      'alpha',
      '1.0.0',
      'id: alpha\nversion: 1.0.0\nsdk: 2\nkind: platform\norigins: []\ncomponents: []\n',
    )

    let error: unknown
    try {
      await loadPackageDirectory(dir)
    } catch (caught) {
      error = caught
    }
    expect(error).toBeInstanceOf(PackageLoadError)
    if (!(error instanceof PackageLoadError)) throw new Error('预期 PackageLoadError')
    expect(error.code).toBe('INVALID_MANIFEST')
    expect(error.issues?.length).toBeGreaterThan(0)
  })

  it('目录名必须形如 <id>@<semver>，且与 manifest id/version 严格相等', async () => {
    const root = createTempDir()
    const validManifest = VALID_MANIFEST

    const badName = join(root, 'not-a-package')
    mkdirSync(badName, { recursive: true })
    writePackage(badName, validManifest)
    await expectLoadError(loadPackageDirectory(badName), 'INVALID_CONTENT')

    const wrongVersion = join(root, 'alpha@9.9.9')
    mkdirSync(wrongVersion, { recursive: true })
    writePackage(wrongVersion, validManifest)
    await expectLoadError(loadPackageDirectory(wrongVersion), 'INVALID_CONTENT')

    const wrongId = join(root, 'mentor@1.0.0')
    mkdirSync(wrongId, { recursive: true })
    writePackage(wrongId, validManifest)
    await expectLoadError(loadPackageDirectory(wrongId), 'INVALID_CONTENT')
  })

  it('目录名解析：只接受 <id>@<semver>（含预发布段）', () => {
    expect(parsePackageDirectoryName('alpha@1.2.0')).toEqual({ id: 'alpha', version: '1.2.0' })
    expect(parsePackageDirectoryName('alpha@1.2.0-beta.1')).toEqual({ id: 'alpha', version: '1.2.0-beta.1' })
    expect(parsePackageDirectoryName('alpha')).toBeUndefined()
    expect(parsePackageDirectoryName('alpha@1.2')).toBeUndefined()
    expect(parsePackageDirectoryName('alpha@abc')).toBeUndefined()
    expect(parsePackageDirectoryName('@1.2.0')).toBeUndefined()
    expect(parsePackageDirectoryName('alpha@')).toBeUndefined()
  })

  it('包内符号链接（文件 / 目录 / package.yaml）一律 UNSAFE_PATH', async () => {
    // 先记录正常哈希：加入符号链接后，即使 expectedHash 与「加链接前」完全一致，也必须拒载
    // （哈希覆盖集 ≠ 实际加载集的绕过面）。
    const hashBeforeLink = createPackageDir()
    const recordedHash = computePackageDirectoryHash(hashBeforeLink)
    const linkRoot = createTempDir()
    const linkDir = join(linkRoot, 'alpha@1.0.0')
    mkdirSync(linkDir, { recursive: true })
    writePackage(linkDir)
    rmSync(join(linkDir, 'package.yaml'))
    symlinkSync(join(hashBeforeLink, 'package.yaml'), join(linkDir, 'package.yaml'))
    await expectLoadError(loadPackageDirectory(linkDir, recordedHash), 'UNSAFE_PATH')

    const outside = createTempDir()
    writeFile(outside, 'evil.yaml', 'id: evil\n')
    const outsideFile = join(outside, 'evil.yaml')
    const outsideDir = join(outside, 'sources')
    mkdirSync(outsideDir, { recursive: true })
    writeFile(outsideDir, 'x.yaml', 'id: x\n')

    const fileLinkDir = createPackageDir()
    symlinkSync(outsideFile, join(fileLinkDir, 'endpoints.yaml'))
    await expectLoadError(loadPackageDirectory(fileLinkDir), 'UNSAFE_PATH')

    const dirLinkDir = createPackageDir()
    symlinkSync(outsideDir, join(dirLinkDir, 'sources'))
    await expectLoadError(loadPackageDirectory(dirLinkDir), 'UNSAFE_PATH')

    const manifestLinkRoot = createTempDir()
    const manifestLinkDir = join(manifestLinkRoot, 'alpha@1.0.0')
    mkdirSync(manifestLinkDir, { recursive: true })
    symlinkSync(outsideFile, join(manifestLinkDir, 'package.yaml'))
    await expectLoadError(loadPackageDirectory(manifestLinkDir), 'UNSAFE_PATH')
  })

  it('非普通文件（目录冒充 package.yaml 等）报 IO_ERROR，不静默当缺清单', async () => {
    const dir = createPackageDir()
    rmSync(join(dir, 'package.yaml'))
    mkdirSync(join(dir, 'package.yaml'))
    await expectLoadError(loadPackageDirectory(dir), 'IO_ERROR')
  })

  it('scan 隔离坏包：好包照常加载，坏包只进 failed，跳过隐藏与非包目录', async () => {
    const root = createTempDir()
    const good = join(root, 'alpha@1.0.0')
    mkdirSync(good, { recursive: true })
    writePackage(good)

    const broken = join(root, 'broken@1.0.0')
    mkdirSync(broken, { recursive: true })
    writePackage(broken, 'components: [\n')

    const hidden = join(root, '.hidden@1.0.0')
    mkdirSync(hidden, { recursive: true })
    writePackage(hidden)

    mkdirSync(join(root, 'not-a-package'), { recursive: true })
    writeFile(root, 'stray@1.0.0', 'not a directory')
    // 严格 semver：`alpha@1.0` / `alpha@abc` 静默跳过，不报 failed。
    const looseVersion = join(root, 'alpha@1.0')
    mkdirSync(looseVersion, { recursive: true })
    writePackage(looseVersion)

    const scan = await scanPackageRoot(root)
    expect(scan.loaded.map((loaded) => loaded.manifest.id)).toEqual(['alpha'])
    expect(scan.failed).toHaveLength(1)
    expect(scan.failed[0]).toMatchObject({ dir: broken, code: 'INVALID_YAML' })
  })

  it('scan 注册根不存在时返回空结果而不是抛错', async () => {
    const root = createTempDir()
    await expect(scanPackageRoot(join(root, 'missing'))).resolves.toEqual({ loaded: [], failed: [] })
  })
})
