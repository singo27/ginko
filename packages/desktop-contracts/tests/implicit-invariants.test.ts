/**
 * `@ginko/desktop-contracts` 隐含不变量回归测试（CT-01 / CT-03 / CT-04 / CT-05 / CT-07）。
 */
import { describe, expect, it } from 'vitest'
import {
  buildSearchUrl,
  clampRectToWorkAreas,
  compareSemver,
  deriveActiveTools,
  isAppVersionCompatible,
  isCapabilityAllowedForViewKind,
  parseWindowContentJson,
  resolveComponentGraph,
  validateEndpointDecl,
  validatePlatformPackageManifest,
  validateScriptManifest,
  type EndpointDecl,
  type PackageComponent,
  type PlatformPackageManifest,
  type ToolDeclarationSet,
  type ViewKind,
} from '../src'

const BASE_PLATFORM: PackageComponent = {
  id: 'demo.platform',
  kind: 'platform',
  activation: 'required',
  requires: [],
  provides: ['platform:demo'],
}

const BASE_SCRIPT: PackageComponent = {
  id: 'demo.script',
  kind: 'script',
  activation: 'required',
  requires: ['platform:demo'],
  provides: ['script:s1'],
}

function makeManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'demo',
    version: '1.0.0',
    sdk: 1,
    kind: 'platform',
    origins: ['https://example.com'],
    components: [BASE_PLATFORM, BASE_SCRIPT],
    ...overrides,
  }
}

function makeEndpoint(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'demo.list',
    method: 'GET',
    origin: 'https://example.com',
    pathTemplate: '/api/list',
    effect: 'read',
    response: { kind: 'json', schema: './schemas/list.json', maxBytes: 1024 },
    ...overrides,
  }
}

function makeScript(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'demo-run',
    label: 'Demo Run',
    entry: './scripts/run.js',
    session: { platform: 'demo' },
    permissions: ['nav'],
    inputs: { from: { type: 'string', required: true } },
    outputs: [{ kind: 'file', name: 'out' }],
    limits: {
      step_timeout_ms: 5_000,
      total_timeout_ms: 30_000,
      max_steps: 10,
      max_poll_attempts: 5,
      max_artifact_bytes: 1024,
    },
    ...overrides,
  }
}

describe('CT-01 · deriveActiveTools 工具名称唯一性', () => {
  it('重复 tool.name 不会重复进入 active，第二次出现记入 issues 且总条目守恒', () => {
    const manifest: PlatformPackageManifest = {
      id: 'demo',
      version: '1.0.0',
      sdk: 1,
      kind: 'platform',
      origins: ['https://example.com'],
      components: [BASE_PLATFORM, BASE_SCRIPT],
    }
    const resolution = resolveComponentGraph(manifest, new Set())
    const decls: ToolDeclarationSet = {
      tools: [
        { name: 'dup', uses: 'script:s1' },
        { name: 'dup', uses: 'script:s1' },
      ],
      endpoints: new Map<string, EndpointDecl>(),
      scripts: new Set(['s1']),
      actions: new Set(),
      identities: new Set(),
    }

    const res = deriveActiveTools(manifest, resolution, decls)
    expect(res.active).toHaveLength(1)
    expect(res.active[0]?.name).toBe('dup')
    expect(res.issues).toHaveLength(1)
    expect(res.issues[0]?.name).toBe('dup')
    expect(res.active.length + res.inactive.length + res.issues.length).toBe(decls.tools.length)
  })
})

describe('CT-03 · SemVer 2.0.0 预发布版本排序', () => {
  it('数值预发布段按数值比较、数值小于非数值、短列表小于长列表', () => {
    expect(compareSemver('1.0.0-alpha.10', '1.0.0-alpha.2')).toBeGreaterThan(0)
    expect(compareSemver('1.0.0-alpha.2', '1.0.0-alpha.10')).toBeLessThan(0)
    expect(isAppVersionCompatible('1.0.0-alpha.10', '1.0.0-alpha.2')).toBe(true)
    expect(isAppVersionCompatible('1.0.0-alpha.2', '1.0.0-alpha.10')).toBe(false)

    // SemVer 2.0.0 §11.4 经典序：alpha < alpha.1 < alpha.beta < beta < beta.2 < beta.11 < rc.1 < 1.0.0
    const ordered = [
      '1.0.0-alpha',
      '1.0.0-alpha.1',
      '1.0.0-alpha.beta',
      '1.0.0-beta',
      '1.0.0-beta.2',
      '1.0.0-beta.11',
      '1.0.0-rc.1',
      '1.0.0',
    ]
    for (let i = 0; i < ordered.length; i += 1) {
      expect(compareSemver(ordered[i]!, ordered[i]!)).toBe(0)
      for (let j = i + 1; j < ordered.length; j += 1) {
        expect(compareSemver(ordered[i]!, ordered[j]!)).toBeLessThan(0)
        expect(compareSemver(ordered[j]!, ordered[i]!)).toBeGreaterThan(0)
      }
    }
    // 数值段 < 非数值段
    expect(compareSemver('1.0.0-1', '1.0.0-alpha')).toBeLessThan(0)
  })
})

describe('CT-04 · 声明校验器 fail-closed 缺口', () => {
  it('拒绝非法端口的 EndpointDecl.origin', () => {
    const res = validateEndpointDecl(makeEndpoint({ origin: 'https://example.com:99999' }))
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.issues.some((i) => i.path === 'origin')).toBe(true)
    }
  })

  it('拒绝 headers 中的 CRLF / NUL 注入', () => {
    const crlfVal = validateEndpointDecl(makeEndpoint({ headers: { 'X-A': 'v\r\nCookie: x=1' } }))
    expect(crlfVal.ok).toBe(false)

    const lfVal = validateEndpointDecl(makeEndpoint({ headers: { 'X-A': 'v\nX-Inject: 1' } }))
    expect(lfVal.ok).toBe(false)

    const crlfKey = validateEndpointDecl(makeEndpoint({ headers: { 'X-A\r\nX-B': '1' } }))
    expect(crlfKey.ok).toBe(false)

    const valid = validateEndpointDecl(makeEndpoint({ headers: { 'X-Custom': 'ok' } }))
    expect(valid.ok).toBe(true)
  })

  it('拒绝 step_timeout_ms > total_timeout_ms', () => {
    const res = validateScriptManifest(
      makeScript({
        limits: {
          step_timeout_ms: 60_000,
          total_timeout_ms: 1_000,
          max_steps: 10,
          max_poll_attempts: 5,
          max_artifact_bytes: 1024,
        },
      }),
    )
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.issues.some((i) => i.path === 'limits.step_timeout_ms')).toBe(true)
    }
  })

  it('拒绝 minimum > maximum 及与类型不一致的 default', () => {
    const badRange = validateEndpointDecl(
      makeEndpoint({
        params: {
          type: 'object',
          properties: {
            count: { type: 'integer', minimum: 100, maximum: 10 },
          },
        },
      }),
    )
    expect(badRange.ok).toBe(false)

    const badDefault = validateEndpointDecl(
      makeEndpoint({
        params: {
          type: 'object',
          properties: {
            count: { type: 'integer', minimum: 1, maximum: 10, default: 'str' },
          },
        },
      }),
    )
    expect(badDefault.ok).toBe(false)

    const floatForInt = validateEndpointDecl(
      makeEndpoint({
        params: {
          type: 'object',
          properties: {
            count: { type: 'integer', default: 1.5 },
          },
        },
      }),
    )
    expect(floatForInt.ok).toBe(false)

    const outOfRangeDefault = validateEndpointDecl(
      makeEndpoint({
        params: {
          type: 'object',
          properties: {
            count: { type: 'integer', minimum: 5, maximum: 10, default: 2 },
          },
        },
      }),
    )
    expect(outOfRangeDefault.ok).toBe(false)
  })

  it('拒绝非规范 http(s) origin 的 PlatformPackageManifest.origins', () => {
    for (const bad of [
      ['javascript:alert(1)'],
      ['*'],
      ['https://*.example.com'],
      ['https://example.com/path'],
      ['https://example.com:99999'],
      ['file:///etc/passwd'],
    ]) {
      const res = validatePlatformPackageManifest(makeManifest({ origins: bad }))
      expect(res.ok, `应拒绝 origins=${JSON.stringify(bad)}`).toBe(false)
    }
    expect(validatePlatformPackageManifest(makeManifest({ origins: ['https://example.com'] })).ok).toBe(true)
    expect(validatePlatformPackageManifest(makeManifest({ origins: ['http://127.0.0.1:8080'] })).ok).toBe(true)
  })
})

describe('CT-05 · clampRectToWorkAreas 非有限数值防护', () => {
  const primary = { x: 0, y: 0, width: 1440, height: 900 }

  it('x/y/width/height 含 NaN 或 Infinity 时仍收敛到有效工作区内有限矩形', () => {
    const cases = [
      { x: Number.NaN, y: 0, width: 1000, height: 700 },
      { x: 0, y: Number.POSITIVE_INFINITY, width: 1000, height: 700 },
      { x: Number.NEGATIVE_INFINITY, y: Number.NaN, width: Number.NaN, height: Number.POSITIVE_INFINITY },
    ]
    for (const rect of cases) {
      const out = clampRectToWorkAreas(rect, [primary])
      expect(Number.isFinite(out.x)).toBe(true)
      expect(Number.isFinite(out.y)).toBe(true)
      expect(Number.isFinite(out.width)).toBe(true)
      expect(Number.isFinite(out.height)).toBe(true)
      expect(out.x).toBeGreaterThanOrEqual(primary.x)
      expect(out.y).toBeGreaterThanOrEqual(primary.y)
      expect(out.x + out.width).toBeLessThanOrEqual(primary.x + primary.width)
      expect(out.y + out.height).toBeLessThanOrEqual(primary.y + primary.height)
    }
  })
})

describe('CT-07 · protocol / search-engines / view-allowlist 守卫缺口', () => {
  it('parseWindowContentJson 校验 SettingsSectionView 闭集', () => {
    expect(parseWindowContentJson('{"kind":"settings","section":"__bogus__"}')).toEqual({ kind: 'browse' })
    expect(parseWindowContentJson('{"kind":"settings","section":"appearance"}')).toEqual({
      kind: 'settings',
      section: 'appearance',
    })
  })

  it('buildSearchUrl 强制 https:// 模板，非 https 模板回落默认引擎', () => {
    expect(buildSearchUrl('javascript:alert("%s")', 'x')).toBe('https://www.bing.com/search?q=x')
    expect(buildSearchUrl('http://evil.example/search?q=%s', 'x')).toBe('https://www.bing.com/search?q=x')
    expect(buildSearchUrl('data:text/html,%s', 'x')).toBe('https://www.bing.com/search?q=x')
    expect(buildSearchUrl('https://example.com/search?q=%s', 'a b')).toBe('https://example.com/search?q=a%20b')
  })

  it('isCapabilityAllowedForViewKind 对未知 viewKind 与原型键返回 false 而非抛异常', () => {
    expect(isCapabilityAllowedForViewKind('invalid' as ViewKind, 'nav_go')).toBe(false)
    expect(isCapabilityAllowedForViewKind('toString' as ViewKind, 'nav_go')).toBe(false)
    expect(isCapabilityAllowedForViewKind('__proto__' as ViewKind, 'nav_go')).toBe(false)
  })
})
