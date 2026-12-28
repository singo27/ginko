import { describe, expect, it } from 'vitest'
import {
  clampCompanionMaxOldSpaceMb,
  isPureJsExtensionEntry,
  parseSkillMarkdown,
  sanitizeCompanionMeta,
  validateCompanionControlResultData,
  validatePlatformPackageManifest,
} from '../src/index'

describe('@ginko/plugin-sdk 纯契约与校验', () => {
  it('sanitizeCompanionMeta 过滤凭据/原型污染键并强制字节上限', () => {
    const clean = sanitizeCompanionMeta({
      platforms: [{ id: 'demo', label: '示例' }],
      token: 'secret',
      password: '123',
      nested: { authorization: 'Bearer x', ok: true },
    })
    expect(clean).toEqual({
      platforms: [{ id: 'demo', label: '示例' }],
      nested: { ok: true },
    })
    expect(sanitizeCompanionMeta({ big: 'x'.repeat(5000) })).toBeUndefined()
  })

  it('validateCompanionControlResultData 拒绝超限数据且不截断', () => {
    expect(validateCompanionControlResultData({ ok: true }).ok).toBe(true)
    const oversized = validateCompanionControlResultData({ buf: 'a'.repeat(2048) }, 512)
    expect(oversized.ok).toBe(false)
  })

  it('clampCompanionMaxOldSpaceMb 夹取至 [256, 4096]', () => {
    expect(clampCompanionMaxOldSpaceMb(64)).toBe(256)
    expect(clampCompanionMaxOldSpaceMb(99999)).toBe(4096)
    expect(clampCompanionMaxOldSpaceMb(Number.NaN)).toBe(1024)
  })

  it('validatePlatformPackageManifest 支持通用 extendsPackage 与 nativeRuntimes 契约', () => {
    const hostPkg = validatePlatformPackageManifest({
      id: 'analytics-hub',
      version: '1.0.0',
      sdk: 1,
      kind: 'platform',
      display: {
        name: '分析工作台',
        shortBadge: '分析',
        accent: 'slate',
        description: '本地分析插件',
        portals: [],
      },
      origins: [],
      nativeRuntimes: [{ manifestPath: 'companion/native-runtime.json' }],
    })
    expect(hostPkg.ok).toBe(true)

    const extPkg = validatePlatformPackageManifest({
      id: 'demo-connector',
      version: '1.0.0',
      sdk: 1,
      kind: 'extension',
      extendsPackage: 'analytics-hub',
      extensionEntry: 'module/index.cjs',
      display: {
        name: '示例连接器',
        shortBadge: '示例',
        accent: 'indigo',
        description: '进程内扩展模块',
        portals: [{ name: '后台', desc: '进入后台', url: 'https://demo.example.com/home' }],
      },
      origins: ['https://demo.example.com'],
    })
    expect(extPkg.ok).toBe(true)

    const badSelfExt = validatePlatformPackageManifest({
      id: 'demo-connector',
      version: '1.0.0',
      sdk: 1,
      kind: 'extension',
      extendsPackage: 'demo-connector',
      extensionEntry: 'extension/index.cjs',
      display: {
        name: '示例连接器',
        shortBadge: '示例',
        accent: 'indigo',
        description: '自引用非法',
        portals: [],
      },
      origins: [],
    })
    expect(badSelfExt.ok).toBe(false)

    for (const retired of [
      { components: [] },
      { peerExports: { tools: ['a'] } },
      { peerAccess: { targetPackageId: 'hub', tools: ['a'] } },
      { permissions: ['read'] },
      { dependencies: { hub: '^1.0.0' } },
    ]) {
      const res = validatePlatformPackageManifest({
        id: 'analytics-hub',
        version: '1.0.0',
        sdk: 1,
        kind: 'platform',
        display: {
          name: '分析工作台',
          shortBadge: '分析',
          accent: 'slate',
          description: '本地分析插件',
          portals: [],
        },
        origins: [],
        ...retired,
      })
      expect(res.ok).toBe(false)
    }
  })

  it('parseSkillMarkdown 校验命名空间与必填 Frontmatter', () => {
    const raw = [
      '---',
      'id: demo/run',
      'name: 运行示例',
      'whenToUse: 当用户要求运行示例时',
      'tools: [demo_run]',
      'samplePrompts: [运行一次示例]',
      '---',
      '# SOP',
      '1. 执行 `demo_run`。',
    ].join('\n')
    const parsed = parseSkillMarkdown(raw, 'demo')
    expect(parsed.ok).toBe(true)
    const wrongNs = parseSkillMarkdown(raw, 'other')
    expect(wrongNs.ok).toBe(false)
  })

  it('isPureJsExtensionEntry 与 validatePlatformPackageManifest 严拒非纯 JS 扩展、孤立 extensionEntry 及嵌套未知字段', () => {
    expect(isPureJsExtensionEntry('extension/index.cjs')).toBe(true)
    expect(isPureJsExtensionEntry('extension/index.mjs')).toBe(true)
    expect(isPureJsExtensionEntry('extension/index.js')).toBe(true)
    for (const bad of [
      'extension/native.node',
      'extension/lib.so',
      'extension/lib.dll',
      'extension/index.ts',
      '../escape.cjs',
      '.hidden/index.cjs',
      '/abs/index.cjs',
    ]) {
      expect(isPureJsExtensionEntry(bad), bad).toBe(false)
    }

    const base = {
      id: 'ext-demo',
      version: '1.0.0',
      sdk: 1,
      kind: 'extension',
      origins: ['https://demo.example.com'],
    }
    expect(
      validatePlatformPackageManifest({ ...base, extendsPackage: 'hub', extensionEntry: 'extension/native.node' }).ok,
    ).toBe(false)
    expect(validatePlatformPackageManifest({ ...base, extensionEntry: 'extension/index.cjs' }).ok).toBe(false)
    expect(validatePlatformPackageManifest({ ...base, extendsPackage: 'hub' }).ok).toBe(false)
    expect(
      validatePlatformPackageManifest({
        ...base,
        kind: 'platform',
        display: { name: 'A', shortBadge: 'A', accent: 'indigo', description: 'd', portals: [], unknownField: 1 },
      }).ok,
    ).toBe(false)
    expect(
      validatePlatformPackageManifest({
        ...base,
        kind: 'platform',
        identityProbe: { accountQueryParams: ['bad param!'] },
      }).ok,
    ).toBe(false)
    expect(
      validatePlatformPackageManifest({
        ...base,
        kind: 'platform',
        nativeRuntimes: [{ manifestPath: 'companion/rt.json', extra: true }],
      }).ok,
    ).toBe(false)
    expect(
      validatePlatformPackageManifest({ ...base, kind: 'platform', origins: ['http://evil.example.com'] }).ok,
    ).toBe(false)
  })
})
