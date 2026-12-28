/**
 * 平台/扩展包清单契约单测（v0.6.0：极简清单、`extendsPackage`、`nativeRuntimes`，零组件图与零 peerAccess）。
 */
import { describe, expect, it } from 'vitest'
import {
  isPureJsExtensionEntry as isPureJsFromSdk,
  resolvePackageAccess as resolveAccessFromSdk,
  validatePlatformPackageManifest as validateFromSdk,
} from '@ginko/plugin-sdk'
import {
  isPureJsExtensionEntry,
  resolvePackageAccess,
  validatePlatformPackageManifest,
  type ManifestIssue,
  type PlatformPackageManifest,
} from '../src/platform-package'
import { validatePlatformPackageManifest as validateFromBarrel } from '../src'

function baseManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'alpha',
    version: '1.0.0',
    sdk: 1,
    kind: 'platform',
    origins: ['https://compass.portal-alpha.com', 'https://fxg.portal-alpha.com'],
    ...overrides,
  }
}

function expectValid(input: unknown): PlatformPackageManifest {
  const result = validatePlatformPackageManifest(input)
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error(result.issues.map((entry) => entry.message).join('；'))
  return result.manifest
}

function expectIssues(input: unknown): ManifestIssue[] {
  const result = validatePlatformPackageManifest(input)
  expect(result.ok).toBe(false)
  if (result.ok) throw new Error('期望校验失败，但清单被接受')
  return result.issues
}

describe('validatePlatformPackageManifest（v0.6.0）', () => {
  it('接受最小合法平台包清单并归一化副本', () => {
    const manifest = expectValid(baseManifest())
    expect(manifest.id).toBe('alpha')
    expect(manifest.version).toBe('1.0.0')
    expect(manifest.sdk).toBe(1)
    expect(manifest.kind).toBe('platform')
    expect(manifest.origins).toEqual(['https://compass.portal-alpha.com', 'https://fxg.portal-alpha.com'])
    expect(validateFromBarrel).toBe(validatePlatformPackageManifest)
    expect(validatePlatformPackageManifest).toBe(validateFromSdk)
    expect(isPureJsExtensionEntry).toBe(isPureJsFromSdk)
    expect(resolvePackageAccess).toBe(resolveAccessFromSdk)
  })

  it('拒绝未知顶层字段与已退役的 components / peerAccess / peerExports / permissions 字段', () => {
    for (const deadField of [
      { components: [] },
      { permissions: ['nav'] },
      { dependencies: { x: '^1' } },
      { peerExports: { tools: ['a'] } },
      { peerAccess: { targetPackageId: 'beta', tools: ['b'] } },
      { unknownExtra: true },
    ]) {
      expect(validatePlatformPackageManifest(baseManifest(deadField)).ok).toBe(false)
    }
  })

  it('支持官方进程内扩展模块声明 extendsPackage + extensionEntry，并校验路径安全与自引用', () => {
    const ext = expectValid(
      baseManifest({
        id: 'alpha-ext',
        kind: 'extension',
        extendsPackage: 'alpha',
        extensionEntry: 'module/index.cjs',
      }),
    )
    expect(ext.extendsPackage).toBe('alpha')
    expect(ext.extensionEntry).toBe('module/index.cjs')

    expect(
      expectIssues(baseManifest({ extendsPackage: 'alpha', extensionEntry: 'module/index.cjs' })).some(
        (i) => i.path === 'extendsPackage',
      ),
    ).toBe(true)
    expect(
      expectIssues(baseManifest({ id: 'alpha-ext', extendsPackage: 'alpha' })).some((i) => i.path === 'extensionEntry'),
    ).toBe(true)
    expect(
      expectIssues(baseManifest({ id: 'alpha-ext', extendsPackage: 'alpha', extensionEntry: '../evil.js' })).some(
        (i) => i.path === 'extensionEntry',
      ),
    ).toBe(true)
    expect(
      expectIssues(baseManifest({ id: 'alpha-ext', extensionEntry: 'module/index.cjs' })).some(
        (i) => i.path === 'extendsPackage',
      ),
    ).toBe(true)
    for (const badExt of ['module/addon.node', 'module/lib.so', 'module/lib.dll', '.hidden/index.cjs']) {
      expect(
        expectIssues(baseManifest({ id: 'alpha-ext', extendsPackage: 'alpha', extensionEntry: badExt })).some(
          (i) => i.path === 'extensionEntry',
        ),
        badExt,
      ).toBe(true)
    }
  })

  it('支持通用旁路原生运行时清单引用 nativeRuntimes，并校验相对 JSON 路径安全', () => {
    const manifest = expectValid(
      baseManifest({
        nativeRuntimes: [{ manifestPath: 'companion/native-runtime.json' }],
      }),
    )
    expect(manifest.nativeRuntimes).toEqual([{ manifestPath: 'companion/native-runtime.json' }])

    for (const badPath of ['../outside.json', '/abs.json', 'companion/runtime.txt', '.hidden/runtime.json']) {
      expect(
        expectIssues(baseManifest({ nativeRuntimes: [{ manifestPath: badPath }] })).some(
          (i) => i.path === 'nativeRuntimes[0].manifestPath',
        ),
      ).toBe(true)
    }
  })

  it('校验 author / access / download / platforms / identityProbe', () => {
    const manifest = expectValid(
      baseManifest({
        access: 'private',
        author: { id: 'ginko', name: 'Ginko 官方', url: 'https://ginko.tapi.fun', contact: 'support@ginko.tapi.fun' },
        platforms: [
          { id: 'console', label: '控制台' },
          { id: 'console', label: '重复去重' },
        ],
        download: { allowedHosts: ['cdn.portal-alpha.com', 'cdn.portal-alpha.com'] },
        identityProbe: { accountQueryParams: ['aid'], accountJsonFields: ['account_id'] },
      }),
    )
    expect(manifest.access).toBe('private')
    expect(manifest.platforms).toEqual([{ id: 'console', label: '控制台' }])
    expect(manifest.download?.allowedHosts).toEqual(['cdn.portal-alpha.com'])
    expect(manifest.identityProbe?.accountQueryParams).toEqual(['aid'])

    expect(validatePlatformPackageManifest(baseManifest({ download: { allowedHosts: ['*.evil.com'] } })).ok).toBe(false)
    expect(validatePlatformPackageManifest(baseManifest({ author: { id: '../bad', name: 'x' } })).ok).toBe(false)
    expect(validatePlatformPackageManifest(baseManifest({ access: 'secret' })).ok).toBe(false)
  })
})
