/**
 * 平台包轻量运行时（v0.6.0）：可逆注册、幂等启动、并发串行、版本切换、写端点闸门规则注册与官方扩展查询。
 */
import { describe, expect, it } from 'vitest'
import type { EndpointDecl, PlatformPackageManifest } from '@ginko/desktop-contracts'
import { Context } from '../../src/main/bedrock/api'
import { PackageRuntime, type RunningPackageSummary } from '../../src/main/plugins/packages/registry'
import type { LoadedPackage, PackageDeclarations } from '../../src/main/plugins/packages/verify-archive'

function createManifest(version = '1.0.0', overrides: Partial<PlatformPackageManifest> = {}): PlatformPackageManifest {
  return {
    id: 'alpha',
    version,
    sdk: 1,
    kind: 'platform',
    origins: ['https://compass.portal-alpha.com'],
    ...overrides,
  }
}

function endpointDecl(id: string, patch: Partial<EndpointDecl> = {}): EndpointDecl {
  return {
    id,
    method: 'GET',
    origin: 'https://compass.portal-alpha.com',
    pathTemplate: '/api/shop/common/get_shop_info',
    effect: 'read',
    response: { kind: 'json', schema: './schemas/shop-info.json', maxBytes: 1_048_576 },
    ...patch,
  }
}

function createDeclarations(endpoints?: Map<string, EndpointDecl>): PackageDeclarations {
  return {
    endpoints:
      endpoints ??
      new Map<string, EndpointDecl>([
        ['compass.get_shop_info', endpointDecl('compass.get_shop_info')],
        [
          'compass.update_price',
          endpointDecl('compass.update_price', {
            method: 'POST',
            pathTemplate: '/api/price/update',
            effect: 'write',
            gate: { capability: 'endpoint:alpha.compass.update_price' },
          }),
        ],
      ]),
    schemas: new Map(),
  }
}

function createLoaded(
  version = '1.0.0',
  hash = `hash-${version}`,
  overrides: Partial<PlatformPackageManifest> = {},
  declarations?: PackageDeclarations,
): LoadedPackage {
  const manifest = createManifest(version, overrides)
  return {
    dir: `/tmp/${manifest.id}@${version}`,
    hash,
    manifest,
    hasCompanion: false,
    ...(declarations === undefined ? { declarations: createDeclarations() } : { declarations }),
  }
}

function expectStarted(result: { ok: true; summary: RunningPackageSummary }): void {
  expect(result.ok).toBe(true)
}

describe('package runtime (v0.6.0 thin lifecycle)', () => {
  it('启动后可查询 LoadedPackage 与快照，并在 stop 后释放全部资源与写端点规则', async () => {
    const ctx = new Context()
    const registeredRules: unknown[][] = []
    let disposedRules = 0
    const fakeWriteGate = {
      addRules: (rules: readonly unknown[]) => {
        registeredRules.push([...rules])
        return () => {
          disposedRules += 1
        }
      },
    }
    ctx.provide('writeGateSource', fakeWriteGate as never)

    const runtime = new PackageRuntime(ctx)
    const result = await runtime.start(createLoaded('1.0.0'))
    expectStarted(result)
    expect(result.summary).toEqual({
      id: 'alpha',
      version: '1.0.0',
      hash: 'hash-1.0.0',
      status: 'active',
      hasCompanion: false,
    })
    expect(runtime.getRunning('alpha')?.manifest.version).toBe('1.0.0')
    expect(registeredRules).toHaveLength(1)
    expect(registeredRules[0]).toHaveLength(1) // 仅 effect === 'write' 注册进写端点闸门

    await runtime.stop('alpha')
    expect(disposedRules).toBe(1)
    expect(runtime.getRunning('alpha')).toBeUndefined()
    expect(runtime.snapshot()).toEqual([])

    // stop 未知包幂等
    await expect(runtime.stop('alpha')).resolves.toBeUndefined()
  })

  it('同 id 同版本同 hash 重复 start 幂等，并发 start 按 id 串行', async () => {
    const ctx = new Context()
    let addCalls = 0
    ctx.provide('writeGateSource', {
      addRules: () => {
        addCalls += 1
        return () => undefined
      },
    } as never)

    const runtime = new PackageRuntime(ctx)
    const loaded = createLoaded('1.0.0', 'hash-same')
    const results = await Promise.all([runtime.start(loaded), runtime.start(loaded), runtime.start(loaded)])
    for (const r of results) expectStarted(r)
    expect(addCalls).toBe(1)
    expect(runtime.snapshot()).toHaveLength(1)
  })

  it('换版本时先停旧版本再启新版本；新版本挂载失败时回滚恢复旧版本', async () => {
    const ctx = new Context()
    let explodeOnce = false
    let activeCount = 0
    ctx.provide('writeGateSource', {
      addRules: () => {
        if (explodeOnce) {
          explodeOnce = false
          throw new Error('v2 write-gate failed')
        }
        activeCount += 1
        return () => {
          activeCount -= 1
        }
      },
    } as never)

    const runtime = new PackageRuntime(ctx)
    expectStarted(await runtime.start(createLoaded('1.0.0', 'hash-v1')))
    expect(activeCount).toBe(1)

    // 正常升级到 v2
    expectStarted(await runtime.start(createLoaded('2.0.0', 'hash-v2')))
    expect(activeCount).toBe(1)
    expect(runtime.getRunning('alpha')?.manifest.version).toBe('2.0.0')

    // v3 失败时自动回滚恢复 v2
    explodeOnce = true
    await expect(runtime.start(createLoaded('3.0.0', 'hash-v3'))).rejects.toThrow('v2 write-gate failed')
    expect(activeCount).toBe(1)
    expect(runtime.getRunning('alpha')?.manifest.version).toBe('2.0.0')
  })

  it('支持查询指向某主包的已启动官方扩展（listRunningExtensionsFor / isRunningExtensionOf）', async () => {
    const ctx = new Context()
    const runtime = new PackageRuntime(ctx)

    expectStarted(
      await runtime.start(
        createLoaded('1.0.0', 'hash-host', { id: 'host-pkg' }, { endpoints: new Map(), schemas: new Map() }),
      ),
    )
    expectStarted(
      await runtime.start(
        createLoaded(
          '1.0.0',
          'hash-ext',
          {
            id: 'ext-a',
            kind: 'extension',
            extendsPackage: 'host-pkg',
            extensionEntry: 'extension/index.cjs',
          },
          { endpoints: new Map(), schemas: new Map() },
        ),
      ),
    )

    expect(runtime.isRunningExtensionOf('ext-a', 'host-pkg')).toBe(true)
    expect(runtime.isRunningExtensionOf('ext-a', 'other-pkg')).toBe(false)
    expect(runtime.listRunningExtensionsFor('host-pkg').map((item) => item.manifest.id)).toEqual(['ext-a'])

    await runtime.stop('ext-a')
    expect(runtime.isRunningExtensionOf('ext-a', 'host-pkg')).toBe(false)
    expect(runtime.listRunningExtensionsFor('host-pkg')).toEqual([])
  })
})
