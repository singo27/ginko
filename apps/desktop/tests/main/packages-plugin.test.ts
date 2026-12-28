/**
 * `packages` 插件与 PackageRuntime 的薄装配测试（v0.6.0）：
 * 覆盖正式错误码映射、registry（开发态 TOFU + 打包态拒载未签名包）钉版校验、写序回滚与最新版本损坏 fail-closed。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Context, type Plugin } from '../../src/main/bedrock/api'
import { GinkoError } from '@ginko/browser-core'
import type { ShellSnapshot } from '@ginko/desktop-contracts'
import { afterEach, describe, expect, it } from 'vitest'
import { STARTED_PACKAGES_SETTING_KEY } from '../../src/main/bedrock/api'
import { packagesPlugin } from '../../src/main/plugins/packages'
import { computePackageDirectoryHash } from '../../src/main/plugins/packages/verify-archive'

type PackageHandler = (input: { packageId: string }, invocation: unknown) => unknown
type AppProjectionRead = () => Partial<ShellSnapshot['app']>

type FakeHost = {
  ctx: Context
  settings: Map<string, unknown>
  audits: unknown[]
  broadcasts: number
  changes: unknown[]
  handlers: Map<string, PackageHandler>
  projections: AppProjectionRead[]
  control: { failSetStarted: boolean }
}

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ginko-packages-plugin-'))
  tempDirs.push(dir)
  return dir
}

function createHost(root: string, opts: { isPackaged?: boolean } = {}): FakeHost {
  const settings = new Map<string, unknown>()
  const audits: unknown[] = []
  const changes: unknown[] = []
  const handlers = new Map<string, PackageHandler>()
  const projections: AppProjectionRead[] = []
  const control = { failSetStarted: false }
  let broadcasts = 0

  const core = {
    appVersion: '0.6.0',
    isPackaged: opts.isPackaged ?? false,
    store: {
      getSetting: (key: string) => settings.get(key),
      setSetting: (key: string, value: unknown, _now: number) => {
        if (key === STARTED_PACKAGES_SETTING_KEY && control.failSetStarted) {
          throw new Error('settings write failed')
        }
        settings.set(key, value)
      },
    },
    clock: { now: () => 1_700_000_000_000 },
    onAudit: (entry: unknown) => {
      audits.push(entry)
    },
    paths: { userDataDir: root },
  }
  const capabilities = {
    bind: (id: string, handler: PackageHandler) => {
      handlers.set(id, handler)
    },
  }
  const windowManager = {
    windows: new Map<string, unknown>(),
    broadcastAll: () => {
      broadcasts += 1
    },
    applyPlan: () => undefined,
  }
  const projection = {
    contributeApp: (read: AppProjectionRead) => {
      projections.push(read)
    },
  }

  const ctx = new Context().extend({
    core,
    capabilities,
    windowManager,
    projection,
  } as unknown as Partial<Context>)
  ctx.on('ginko:packages/changed', (ids: unknown) => {
    changes.push(ids)
  })

  const plugin = packagesPlugin as Plugin.Object
  plugin.apply(ctx, undefined)

  return {
    ctx,
    settings,
    audits,
    changes,
    handlers,
    projections,
    control,
    get broadcasts() {
      return broadcasts
    },
  }
}

async function invoke(host: FakeHost, capabilityId: string, packageId: string): Promise<unknown> {
  const handler = host.handlers.get(capabilityId)
  if (handler === undefined) throw new Error(`未绑定能力：${capabilityId}`)
  return handler({ packageId }, {})
}

function readAppProjection(host: FakeHost): Partial<ShellSnapshot['app']> {
  const read = host.projections[0]
  if (read === undefined) throw new Error('packages 插件未贡献 app 投影')
  return read()
}

function writePackage(
  root: string,
  directoryName: string,
  manifest: string,
  files: Readonly<Record<string, string>> = {},
): void {
  const dir = join(root, 'packages', directoryName)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.yaml'), manifest)
  for (const [relativePath, content] of Object.entries(files)) {
    const filePath = join(dir, relativePath)
    mkdirSync(dirname(filePath), { recursive: true })
    writeFileSync(filePath, content)
  }
}

function registryPath(root: string): string {
  return join(root, 'packages', 'registry.json')
}

function readRegistry(root: string): {
  version: number
  packages: Record<string, { hash: string; recordedAt: string }>
} {
  return JSON.parse(readFileSync(registryPath(root), 'utf8')) as {
    version: number
    packages: Record<string, { hash: string; recordedAt: string }>
  }
}

const PLATFORM_ONLY_MANIFEST = `id: alpha
version: 1.0.0
sdk: 1
kind: platform
origins: [https://compass.portal-alpha.com]
`

async function catchErrorFrom(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
    return undefined
  } catch (error) {
    return error
  }
}

describe('packages plugin runtime wiring', () => {
  it('没有包目录时保持空投影，pkg_start 返 NOT_FOUND', async () => {
    const root = createTempDir()
    const host = createHost(root)

    expect(readAppProjection(host)).toMatchObject({ startedPackageIds: [], installedPackages: [] })

    const err = await catchErrorFrom(invoke(host, 'pkg_start', 'alpha'))
    expect(err).toBeInstanceOf(GinkoError)
    if (!(err instanceof GinkoError)) throw new Error('预期 GinkoError')
    expect(err.code).toBe('NOT_FOUND')
    expect(host.settings.has(STARTED_PACKAGES_SETTING_KEY)).toBe(false)
    expect(host.audits).toEqual([])
  })

  it('合法包目录可启动并挂载运行时；重复 start 幂等；stop 后状态清理', async () => {
    const root = createTempDir()
    writePackage(root, 'alpha@1.0.0', PLATFORM_ONLY_MANIFEST)
    const host = createHost(root)

    await expect(invoke(host, 'pkg_start', 'alpha')).resolves.toEqual({ ok: true })
    expect(host.settings.get(STARTED_PACKAGES_SETTING_KEY)).toEqual(['alpha'])
    expect(host.audits).toEqual([{ type: 'package_started', packageId: 'alpha' }])
    expect(readAppProjection(host).startedPackageIds).toEqual(['alpha'])

    // 重复 start 幂等：状态与审计不重复。
    await expect(invoke(host, 'pkg_start', 'alpha')).resolves.toEqual({ ok: true })
    expect(host.audits).toHaveLength(1)

    await expect(invoke(host, 'pkg_stop', 'alpha')).resolves.toEqual({ ok: true })
    expect(host.settings.get(STARTED_PACKAGES_SETTING_KEY)).toEqual([])
    expect(readAppProjection(host).startedPackageIds).toEqual([])
    expect(readAppProjection(host).installedPackages?.map((pkg) => pkg.id)).toEqual(['alpha'])
  })

  it('首次成功启动（开发态）原子写入 registry；重复启动读取钉版哈希且不重复记录', async () => {
    const root = createTempDir()
    writePackage(root, 'alpha@1.0.0', PLATFORM_ONLY_MANIFEST)
    const host = createHost(root)

    await expect(invoke(host, 'pkg_start', 'alpha')).resolves.toEqual({ ok: true })
    const expectedHash = computePackageDirectoryHash(join(root, 'packages', 'alpha@1.0.0'))

    const registry = readRegistry(root)
    expect(registry.version).toBe(2)
    expect(registry.packages['alpha@1.0.0']).toMatchObject({ hash: expectedHash })
    expect(registry.packages['alpha@1.0.0']?.recordedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)

    const before = readFileSync(registryPath(root), 'utf8')
    await expect(invoke(host, 'pkg_start', 'alpha')).resolves.toEqual({ ok: true })
    expect(readFileSync(registryPath(root), 'utf8')).toBe(before)
  })

  it('registry 记录的哈希与目录不一致时拒载 PACKAGE_HASH_MISMATCH', async () => {
    const root = createTempDir()
    writePackage(root, 'alpha@1.0.0', PLATFORM_ONLY_MANIFEST)
    const host = createHost(root)

    await expect(invoke(host, 'pkg_start', 'alpha')).resolves.toEqual({ ok: true })
    writeFileSync(join(root, 'packages', 'alpha@1.0.0', 'injected.js'), 'console.log("tampered")\n')

    const error = await catchErrorFrom(invoke(host, 'pkg_start', 'alpha'))
    expect(error).toBeInstanceOf(GinkoError)
    if (!(error instanceof GinkoError)) throw new Error('预期 GinkoError')
    expect(error.code).toBe('PACKAGE_HASH_MISMATCH')
    expect(error.details?.['packageCode']).toBe('HASH_MISMATCH')
    expect(host.settings.get(STARTED_PACKAGES_SETTING_KEY)).toEqual(['alpha'])
  })

  it('registry 损坏或形状非法时 fail-closed（PACKAGE_INVALID），不启动', async () => {
    const corruptCases = [
      '{not-json',
      JSON.stringify({ version: 1, packages: { 'alpha@1.0.0': { hash: 'not-a-sha', recordedAt: 'x' } } }),
      JSON.stringify({ version: 2, packages: {} }),
      JSON.stringify({ version: 1, packages: {}, extra: true }),
    ]

    for (const registry of corruptCases) {
      const root = createTempDir()
      writePackage(root, 'alpha@1.0.0', PLATFORM_ONLY_MANIFEST)
      writeFileSync(registryPath(root), registry)
      const host = createHost(root)

      const error = await catchErrorFrom(invoke(host, 'pkg_start', 'alpha'))
      expect(error, registry).toBeInstanceOf(GinkoError)
      if (!(error instanceof GinkoError)) throw new Error('预期 GinkoError')
      expect(error.code, registry).toBe('PACKAGE_INVALID')
      expect(error.details?.['packageCode']).toBe('INVALID_REGISTRY')
      expect(host.settings.has(STARTED_PACKAGES_SETTING_KEY)).toBe(false)
    }
  })

  it('started 持久化失败时回滚 runtime（写序原子性）', async () => {
    const root = createTempDir()
    writePackage(root, 'alpha@1.0.0', PLATFORM_ONLY_MANIFEST)
    const host = createHost(root)
    host.control.failSetStarted = true

    const error = await catchErrorFrom(invoke(host, 'pkg_start', 'alpha'))
    expect(error).toBeInstanceOf(Error)
    expect(host.settings.has(STARTED_PACKAGES_SETTING_KEY)).toBe(false)
    expect(host.audits).toEqual([])

    host.control.failSetStarted = false
    await expect(invoke(host, 'pkg_start', 'alpha')).resolves.toEqual({ ok: true })
    expect(readAppProjection(host).startedPackageIds).toEqual(['alpha'])
  })

  it('最新版本损坏时 fail-closed（PACKAGE_INVALID），不静默回退旧版本', async () => {
    const root = createTempDir()
    writePackage(root, 'alpha@1.0.0', PLATFORM_ONLY_MANIFEST)
    writePackage(root, 'alpha@2.0.0', 'origins: [\n')
    const host = createHost(root)

    const error = await catchErrorFrom(invoke(host, 'pkg_start', 'alpha'))
    expect(error).toBeInstanceOf(GinkoError)
    if (!(error instanceof GinkoError)) throw new Error('预期 GinkoError')
    expect(error.code).toBe('PACKAGE_INVALID')
    expect(error.message).toContain('alpha@2.0.0')
    expect(host.settings.has(STARTED_PACKAGES_SETTING_KEY)).toBe(false)
  })
})
