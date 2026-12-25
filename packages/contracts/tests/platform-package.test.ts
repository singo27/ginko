/**
 * 平台包组件图契约单测（`docs/decisions/0048`、`docs/design/03-packages/packages.md` §10）。
 *
 * 覆盖：清单校验、非法 input、未知 kind、重复 id / provide、悬空 requires、环、
 * required / optional / gated 三态、gate reason 透传、拓扑序、外部 service / domain 键。
 */
import { describe, expect, it } from 'vitest'
import {
  ACTIVATION_REASONS,
  COMPONENT_KINDS,
  gateSatisfactionKey,
  resolveComponentGraph,
  validatePlatformPackageManifest,
  type GraphIssue,
  type PackageComponent,
  type PlatformPackageManifest,
} from '../src/platform-package'
import { validatePlatformPackageManifest as validateFromBarrel } from '../src'

const COMPASS_PLATFORM: PackageComponent = {
  id: 'compass.platform',
  kind: 'platform',
  activation: 'required',
  requires: [],
  provides: ['platform:compass'],
}

const COMPASS_IDENTITY: PackageComponent = {
  id: 'compass.identity',
  kind: 'identity',
  activation: 'required',
  requires: ['platform:compass', 'service:signedFetch'],
  provides: ['identity:compass'],
}

const COMPASS_ENDPOINTS: PackageComponent = {
  id: 'compass.endpoints',
  kind: 'endpoints',
  activation: 'required',
  requires: ['platform:compass', 'service:signedFetch'],
  provides: ['endpoint:alpha.compass.get_shop_info', 'endpoint:alpha.compass.download_file_sync'],
}

const COMPASS_FINANCE_SCRIPT: PackageComponent = {
  id: 'compass.scripts.finance',
  kind: 'script',
  activation: 'optional',
  requires: ['identity:compass', 'endpoint:alpha.compass.download_file_sync', 'service:scriptRuns'],
  provides: ['script:compass-finance-analysis'],
}

const COMPASS_FINANCE_SOURCE: PackageComponent = {
  id: 'compass.sources.finance',
  kind: 'source',
  activation: 'optional',
  requires: ['script:compass-finance-analysis', 'domain:commerce@^1'],
  provides: ['source:alpha-compass-finance-analysis'],
}

const COMPASS_ORDERS_SCRIPT: PackageComponent = {
  id: 'compass.scripts.orders',
  kind: 'script',
  activation: 'gated',
  gate: { reason: 'not-recorded' },
  requires: ['platform:compass', 'service:signedFetch'],
  provides: ['script:compass-orders'],
}

const FINANCE_COMPONENTS: readonly PackageComponent[] = [
  COMPASS_PLATFORM,
  COMPASS_IDENTITY,
  COMPASS_ENDPOINTS,
  COMPASS_FINANCE_SCRIPT,
  COMPASS_FINANCE_SOURCE,
]

function compassManifest(components: readonly PackageComponent[] = FINANCE_COMPONENTS): PlatformPackageManifest {
  return {
    id: 'alpha',
    version: '1.0.0',
    sdk: 1,
    kind: 'platform',
    origins: ['https://compass.portal-alpha.com', 'https://fxg.portal-alpha.com'],
    permissions: ['nav', 'download'],
    dependencies: { workspace: '^1' },
    components,
  }
}

function allExternalKeys(): Set<string> {
  return new Set(['service:signedFetch', 'service:scriptRuns', 'domain:commerce@^1'])
}

function expectValid(input: unknown): PlatformPackageManifest {
  const result = validatePlatformPackageManifest(input)
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error(result.issues.map((entry) => entry.message).join('；'))
  return result.manifest
}

function expectIssues(input: unknown): GraphIssue[] {
  const result = validatePlatformPackageManifest(input)
  expect(result.ok).toBe(false)
  if (result.ok) throw new Error('期望校验失败，但清单被接受')
  return result.issues
}

describe('组件图闭集', () => {
  it('kind 与 activation reason 与设计文档一致', () => {
    expect(COMPONENT_KINDS).toEqual(['platform', 'identity', 'endpoints', 'script', 'source', 'action', 'ui'])
    expect(ACTIVATION_REASONS).toEqual(['dependency-missing', 'not-recorded', 'approval-required', 'domain-missing'])
  })

  it('gate 满足键是稳定字符串', () => {
    expect(gateSatisfactionKey('compass.scripts.orders')).toBe('gate:compass.scripts.orders')
  })
})

describe('validatePlatformPackageManifest', () => {
  it('接受合法清单并归一化副本', () => {
    const manifest = expectValid(compassManifest())
    expect(manifest.id).toBe('alpha')
    expect(manifest.version).toBe('1.0.0')
    expect(manifest.sdk).toBe(1)
    expect(manifest.kind).toBe('platform')
    expect(manifest.components.map((component) => component.id)).toEqual([
      'compass.platform',
      'compass.identity',
      'compass.endpoints',
      'compass.scripts.finance',
      'compass.sources.finance',
    ])
    expect(manifest.dependencies).toEqual({ workspace: '^1' })
  })

  it('§10.5 的 platform 节点省略 requires 时归一为 []', () => {
    const raw = {
      ...compassManifest(),
      components: [
        { id: 'compass.platform', kind: 'platform', activation: 'required', provides: ['platform:compass'] },
      ],
    }
    const manifest = expectValid(raw)
    expect(manifest.components[0]?.requires).toEqual([])
  })

  it('拒绝非法 input', () => {
    const valid = compassManifest()
    const cases: unknown[] = [
      null,
      undefined,
      42,
      'manifest',
      [],
      {},
      { ...valid, id: '' },
      { ...valid, version: 7 },
      { ...valid, sdk: 2 },
      { ...valid, kind: 'domain' },
      { ...valid, origins: 'https://compass.portal-alpha.com' },
      { ...valid, origins: [1] },
      { ...valid, permissions: [true] },
      { ...valid, dependencies: { workspace: 1 } },
      { ...valid, components: 'none' },
      { ...valid, components: [null] },
    ]
    for (const input of cases) {
      expect(validatePlatformPackageManifest(input).ok).toBe(false)
    }
  })

  it('拒绝未知 kind', () => {
    const issues = expectIssues({
      ...compassManifest(),
      components: [{ ...COMPASS_PLATFORM, kind: 'widget' }],
    })
    expect(issues.some((entry) => entry.code === 'unknown-kind' && entry.componentId === 'compass.platform')).toBe(true)
  })

  it('拒绝重复组件 id', () => {
    const issues = expectIssues(compassManifest([COMPASS_PLATFORM, { ...COMPASS_IDENTITY, id: 'compass.platform' }]))
    expect(issues.some((entry) => entry.code === 'duplicate-id')).toBe(true)
  })

  it('拒绝重复 provide（跨节点与同节点重复）', () => {
    const crossNode = expectIssues(
      compassManifest([COMPASS_PLATFORM, { ...COMPASS_PLATFORM, id: 'compass.platform2' }]),
    )
    expect(crossNode.some((entry) => entry.code === 'duplicate-provide')).toBe(true)

    const sameNode = expectIssues({
      ...compassManifest(),
      components: [{ ...COMPASS_PLATFORM, provides: ['platform:compass', 'platform:compass'] }],
    })
    expect(sameNode.some((entry) => entry.code === 'duplicate-provide')).toBe(true)
  })

  it('拒绝悬空 requires，但 service / domain 外键不算悬空', () => {
    const issues = expectIssues(
      compassManifest([
        COMPASS_PLATFORM,
        {
          ...COMPASS_FINANCE_SCRIPT,
          requires: ['identity:compass', 'endpoint:alpha.compass.not_declared'],
        },
      ]),
    )
    expect(
      issues.some((entry) => entry.code === 'dangling-require' && entry.componentId === 'compass.scripts.finance'),
    ).toBe(true)

    // 合法清单里的 service:signedFetch / service:scriptRuns / domain:commerce@^1 都不应被误判。
    expectValid(compassManifest())
  })

  it('拒绝依赖环', () => {
    const cycleA: PackageComponent = {
      id: 'cycle.a',
      kind: 'script',
      activation: 'optional',
      requires: ['script:b'],
      provides: ['script:a'],
    }
    const cycleB: PackageComponent = {
      id: 'cycle.b',
      kind: 'script',
      activation: 'required',
      requires: ['script:a'],
      provides: ['script:b'],
    }
    const issues = expectIssues(compassManifest([COMPASS_PLATFORM, cycleA, cycleB]))
    expect(issues.some((entry) => entry.code === 'cycle')).toBe(true)
  })

  it('gate 只允许出现在 gated 节点，且 gated 必须给出闭集内 reason', () => {
    const gateOnOptional = expectIssues({
      ...compassManifest(),
      components: [{ ...COMPASS_FINANCE_SCRIPT, gate: { reason: 'not-recorded' } }],
    })
    expect(gateOnOptional.some((entry) => entry.code === 'invalid-manifest')).toBe(true)

    const gatedWithoutGate = expectIssues({
      ...compassManifest(),
      components: [{ ...COMPASS_ORDERS_SCRIPT, gate: undefined }],
    })
    expect(gatedWithoutGate.some((entry) => entry.code === 'invalid-manifest')).toBe(true)

    const invalidReason = expectIssues({
      ...compassManifest(),
      components: [{ ...COMPASS_ORDERS_SCRIPT, gate: { reason: 'not-a-reason' } }],
    })
    expect(invalidReason.some((entry) => entry.code === 'invalid-manifest')).toBe(true)
  })

  it('barrel 导出与模块导出一致', () => {
    expect(validateFromBarrel).toBe(validatePlatformPackageManifest)
  })
})

describe('resolveComponentGraph', () => {
  it('完整外部键下激活全部节点，active 按拓扑序', () => {
    const resolution = resolveComponentGraph(compassManifest(), allExternalKeys())
    expect(resolution.issues).toEqual([])
    expect(resolution.inactive).toEqual([])
    expect(resolution.active.map((component) => component.id)).toEqual([
      'compass.platform',
      'compass.identity',
      'compass.endpoints',
      'compass.scripts.finance',
      'compass.sources.finance',
    ])
  })

  it('清单书写顺序不承载语义：依赖在前，拓扑序稳定', () => {
    const reordered = [
      COMPASS_FINANCE_SOURCE,
      COMPASS_FINANCE_SCRIPT,
      COMPASS_IDENTITY,
      COMPASS_ENDPOINTS,
      COMPASS_PLATFORM,
    ]
    const resolution = resolveComponentGraph(compassManifest(reordered), allExternalKeys())
    expect(resolution.issues).toEqual([])
    expect(resolution.active.map((component) => component.id)).toEqual([
      'compass.platform',
      'compass.identity',
      'compass.endpoints',
      'compass.scripts.finance',
      'compass.sources.finance',
    ])

    const position = new Map(resolution.active.map((component, index) => [component.id, index]))
    for (const component of resolution.active) {
      for (const key of component.requires) {
        const provider = resolution.active.find((candidate) => candidate.provides.includes(key))
        if (provider === undefined) continue
        expect(position.get(provider.id) ?? -1).toBeLessThan(position.get(component.id) ?? -1)
      }
    }
  })

  it('optional 缺依赖时跳过，包继续启动，inactive 按清单顺序', () => {
    const keys = new Set(['service:signedFetch', 'domain:commerce@^1'])
    const resolution = resolveComponentGraph(compassManifest(), keys)
    expect(resolution.issues).toEqual([])
    expect(resolution.active.map((component) => component.id)).toEqual([
      'compass.platform',
      'compass.identity',
      'compass.endpoints',
    ])
    expect(resolution.inactive).toEqual([
      { componentId: 'compass.scripts.finance', reason: 'dependency-missing' },
      { componentId: 'compass.sources.finance', reason: 'dependency-missing' },
    ])
  })

  it('外部 domain 键不满足时 source 跳过，其余照常', () => {
    const keys = new Set(['service:signedFetch', 'service:scriptRuns'])
    const resolution = resolveComponentGraph(compassManifest(), keys)
    expect(resolution.issues).toEqual([])
    expect(resolution.active.map((component) => component.id)).toEqual([
      'compass.platform',
      'compass.identity',
      'compass.endpoints',
      'compass.scripts.finance',
    ])
    expect(resolution.inactive).toEqual([{ componentId: 'compass.sources.finance', reason: 'dependency-missing' }])
  })

  it('required 缺依赖：记 required-inactive 且整包不部分挂载', () => {
    const resolution = resolveComponentGraph(compassManifest([COMPASS_PLATFORM, COMPASS_IDENTITY]), new Set())
    expect(resolution.active).toEqual([])
    expect(resolution.inactive).toEqual([])
    expect(
      resolution.issues.some((entry) => entry.code === 'required-inactive' && entry.componentId === 'compass.identity'),
    ).toBe(true)
  })

  it('required 节点依赖被跳过的 optional 节点时也整包失败', () => {
    const consumer: PackageComponent = {
      id: 'compass.sources.finance-required',
      kind: 'source',
      activation: 'required',
      requires: ['script:compass-finance-analysis'],
      provides: ['source:alpha-compass-finance-analysis-required'],
    }
    const resolution = resolveComponentGraph(
      compassManifest([...FINANCE_COMPONENTS, consumer]),
      new Set(['service:signedFetch', 'domain:commerce@^1']),
    )
    expect(resolution.active).toEqual([])
    expect(
      resolution.issues.some((entry) => entry.code === 'required-inactive' && entry.componentId === consumer.id),
    ).toBe(true)
  })

  it('gated：依赖不满足时记 dependency-missing（即使 gate 已满足也不越级激活）', () => {
    const resolution = resolveComponentGraph(
      compassManifest([COMPASS_PLATFORM, COMPASS_ORDERS_SCRIPT]),
      new Set([gateSatisfactionKey(COMPASS_ORDERS_SCRIPT.id)]),
    )
    expect(resolution.issues).toEqual([])
    expect(resolution.active.map((component) => component.id)).toEqual(['compass.platform'])
    expect(resolution.inactive).toEqual([{ componentId: 'compass.scripts.orders', reason: 'dependency-missing' }])
  })

  it('gated：依赖满足但闸门未满足时按 gate.reason 跳过', () => {
    const resolution = resolveComponentGraph(
      compassManifest([COMPASS_PLATFORM, COMPASS_ORDERS_SCRIPT]),
      new Set(['service:signedFetch']),
    )
    expect(resolution.issues).toEqual([])
    expect(resolution.active.map((component) => component.id)).toEqual(['compass.platform'])
    expect(resolution.inactive).toEqual([{ componentId: 'compass.scripts.orders', reason: 'not-recorded' }])
  })

  it('gated：外部 gate 键满足且依赖满足时激活', () => {
    const resolution = resolveComponentGraph(
      compassManifest([COMPASS_PLATFORM, COMPASS_ORDERS_SCRIPT]),
      new Set(['service:signedFetch', gateSatisfactionKey(COMPASS_ORDERS_SCRIPT.id)]),
    )
    expect(resolution.issues).toEqual([])
    expect(resolution.inactive).toEqual([])
    expect(resolution.active.map((component) => component.id)).toEqual(['compass.platform', 'compass.scripts.orders'])
  })

  it('gate reason 透传：approval-required / domain-missing 原样写入 inactive', () => {
    const approvalGated: PackageComponent = {
      ...COMPASS_ORDERS_SCRIPT,
      gate: { reason: 'approval-required' },
    }
    const approval = resolveComponentGraph(
      compassManifest([COMPASS_PLATFORM, approvalGated]),
      new Set(['service:signedFetch']),
    )
    expect(approval.inactive).toEqual([{ componentId: 'compass.scripts.orders', reason: 'approval-required' }])

    const domainGated: PackageComponent = {
      ...COMPASS_ORDERS_SCRIPT,
      gate: { reason: 'domain-missing' },
    }
    const domain = resolveComponentGraph(
      compassManifest([COMPASS_PLATFORM, domainGated]),
      new Set(['service:signedFetch']),
    )
    expect(domain.inactive).toEqual([{ componentId: 'compass.scripts.orders', reason: 'domain-missing' }])
  })

  it('依赖环：记 cycle issue，环上 required 记 required-inactive，整包拒载', () => {
    const cycleA: PackageComponent = {
      id: 'cycle.a',
      kind: 'script',
      activation: 'optional',
      requires: ['script:b'],
      provides: ['script:a'],
    }
    const cycleB: PackageComponent = {
      id: 'cycle.b',
      kind: 'script',
      activation: 'required',
      requires: ['script:a'],
      provides: ['script:b'],
    }
    const resolution = resolveComponentGraph(compassManifest([COMPASS_PLATFORM, cycleA, cycleB]), new Set())
    expect(resolution.active).toEqual([])
    expect(resolution.inactive).toEqual([])
    expect(resolution.issues.some((entry) => entry.code === 'cycle')).toBe(true)
    expect(
      resolution.issues.some((entry) => entry.code === 'required-inactive' && entry.componentId === 'cycle.b'),
    ).toBe(true)
  })

  it('自依赖也算环', () => {
    const self: PackageComponent = {
      id: 'self',
      kind: 'script',
      activation: 'optional',
      requires: ['script:self'],
      provides: ['script:self'],
    }
    const resolution = resolveComponentGraph(compassManifest([self]), new Set())
    expect(resolution.issues.some((entry) => entry.code === 'cycle')).toBe(true)
    expect(resolution.active).toEqual([])
  })

  it('直接传入重复 provide 的清单时拒载并报告 issue', () => {
    const resolution = resolveComponentGraph(
      compassManifest([COMPASS_PLATFORM, { ...COMPASS_IDENTITY, provides: ['platform:compass'] }]),
      allExternalKeys(),
    )
    expect(resolution.active).toEqual([])
    expect(resolution.issues.some((entry) => entry.code === 'duplicate-provide')).toBe(true)
  })
})

describe('清单字段 fail-closed 与新增字段', () => {
  it('拒绝未知顶层字段并带字段路径', () => {
    const issues = expectIssues({ ...compassManifest(), extra: 'ignored' })
    expect(issues.some((entry) => entry.code === 'invalid-manifest' && entry.path === 'extra')).toBe(true)
  })

  it('platforms：id 非空、去重、label 可选；未知字段 fail-closed', () => {
    const manifest = expectValid({
      ...compassManifest(),
      platforms: [
        { id: 'compass', label: '甲工作台 / 甲数据看板' },
        { id: 'adcenter' },
        { id: 'compass', label: '重复只保留首个' },
      ],
    })
    expect(manifest.platforms).toEqual([{ id: 'compass', label: '甲工作台 / 甲数据看板' }, { id: 'adcenter' }])

    expect(
      expectIssues({ ...compassManifest(), platforms: [{ id: '' }] }).some((entry) => entry.path === 'platforms[0].id'),
    ).toBe(true)
    expect(
      expectIssues({ ...compassManifest(), platforms: [{ id: 'compass', extra: 1 }] }).some(
        (entry) => entry.path === 'platforms[0].extra',
      ),
    ).toBe(true)
    expect(expectIssues({ ...compassManifest(), platforms: 'compass' }).length).toBeGreaterThan(0)
  })

  it('permissions 用 SCRIPT_PERMISSIONS 闭集校验并去重', () => {
    const manifest = expectValid({
      ...compassManifest(),
      permissions: ['nav', 'platform', 'nav', 'download'],
    })
    expect(manifest.permissions).toEqual(['nav', 'platform', 'download'])
    expect(expectIssues({ ...compassManifest(), permissions: ['root'] }).length).toBeGreaterThan(0)
    expect(expectIssues({ ...compassManifest(), permissions: [3] }).length).toBeGreaterThan(0)
  })

  it('download.allowedHosts：精确 host、去重、禁止通配', () => {
    const manifest = expectValid({
      ...compassManifest(),
      download: { allowedHosts: ['lf-cdn-tos.bytescm.com', 'p3-sign.alphapic.com', 'lf-cdn-tos.bytescm.com'] },
    })
    expect(manifest.download).toEqual({ allowedHosts: ['lf-cdn-tos.bytescm.com', 'p3-sign.alphapic.com'] })

    for (const host of ['*.example.com', 'example.com/path', 'example.com:8443']) {
      const issues = expectIssues({ ...compassManifest(), download: { allowedHosts: [host] } })
      expect(
        issues.some((entry) => entry.path === 'download.allowedHosts[0]'),
        host,
      ).toBe(true)
    }
    expect(
      expectIssues({ ...compassManifest(), download: { allowedHosts: ['cdn.example.com'], extra: 1 } }).some(
        (entry) => entry.path === 'download.extra',
      ),
    ).toBe(true)
  })
})

describe('组件键空间与 kind↔provides', () => {
  it('provides 只允许包内命名空间：service/domain/tool/gate 一律拒载', () => {
    for (const key of ['service:signedFetch', 'domain:commerce@^1', 'tool:whatever', 'gate:compass.platform']) {
      const issues = expectIssues({
        ...compassManifest(),
        components: [{ ...COMPASS_PLATFORM, provides: [key] }],
      })
      expect(
        issues.some((entry) => entry.code === 'invalid-manifest' && entry.path === 'provides'),
        key,
      ).toBe(true)
    }
  })

  it('requires 允许包内命名空间与 service: / domain:，其他前缀拒载', () => {
    const valid = expectValid({
      ...compassManifest(),
      components: [
        COMPASS_PLATFORM,
        {
          ...COMPASS_IDENTITY,
          requires: ['platform:compass', 'service:signedFetch', 'domain:commerce@^1'],
        },
      ],
    })
    expect(valid.components[1]?.requires).toEqual(['platform:compass', 'service:signedFetch', 'domain:commerce@^1'])

    const issues = expectIssues({
      ...compassManifest(),
      components: [{ ...COMPASS_IDENTITY, requires: ['tool:whatever'] }],
    })
    expect(issues.some((entry) => entry.path === 'requires')).toBe(true)
  })

  it('kind↔provides 前缀强制：每个节点至少 1 个 provides 且全部与 kind 对应', () => {
    const mismatched = expectIssues({
      ...compassManifest(),
      components: [{ ...COMPASS_PLATFORM, provides: ['identity:compass'] }],
    })
    expect(mismatched.some((entry) => entry.path === 'provides')).toBe(true)

    const empty = expectIssues({
      ...compassManifest(),
      components: [COMPASS_PLATFORM, { ...COMPASS_IDENTITY, provides: [] }],
    })
    expect(empty.some((entry) => entry.path === 'provides')).toBe(true)

    // 每个 kind 都能按对应前缀通过（ui 没有 depends 之外的约束）。
    const ui: PackageComponent = {
      id: 'compass.ui',
      kind: 'ui',
      activation: 'optional',
      requires: ['platform:compass'],
      provides: ['ui:portal'],
    }
    expect(expectValid(compassManifest([COMPASS_PLATFORM, ui])).components).toHaveLength(2)
  })

  it('组件 id 必须是字母开头的标识符', () => {
    for (const id of ['1compass', 'compass/endpoints', '空 格', '.compass']) {
      const issues = expectIssues(compassManifest([{ ...COMPASS_PLATFORM, id }]))
      expect(
        issues.some((entry) => entry.path === 'components[0].id'),
        id,
      ).toBe(true)
    }
    expect(expectValid(compassManifest([{ ...COMPASS_PLATFORM, id: 'compass.endpoints-v2' }])).components).toHaveLength(
      1,
    )
  })

  it('components 非空且至少一个 platform 节点', () => {
    const empty = expectIssues({ ...compassManifest(), components: [] })
    expect(empty.some((entry) => entry.message.includes('components'))).toBe(true)

    const noPlatform = expectIssues(compassManifest([COMPASS_IDENTITY]))
    expect(noPlatform.some((entry) => entry.message.includes('至少需要一个 kind: platform'))).toBe(true)
  })

  it('组件未知字段 fail-closed 并带字段路径', () => {
    const issues = expectIssues({
      ...compassManifest(),
      components: [{ ...COMPASS_PLATFORM, extra: 1 }],
    })
    expect(issues.some((entry) => entry.code === 'invalid-manifest' && entry.path === 'components[0].extra')).toBe(true)
  })
})

describe('0033 manifest 扩展：author / access / peerExports / peerAccess', () => {
  it('author 与 access 合法声明通过校验并归一化，未知字段与非法 URL fail-closed', () => {
    const manifest = expectValid({
      ...compassManifest(),
      author: {
        id: 'ginko-official',
        name: 'Ginko Official',
        contact: 'support@example.org',
        url: 'https://example.org/plugins',
      },
      access: 'private',
    })
    expect(manifest.author).toEqual({
      id: 'ginko-official',
      name: 'Ginko Official',
      contact: 'support@example.org',
      url: 'https://example.org/plugins',
    })
    expect(manifest.access).toBe('private')

    expect(expectIssues({ ...compassManifest(), access: 'internal' }).some((entry) => entry.path === 'access')).toBe(
      true,
    )
    expect(
      expectIssues({ ...compassManifest(), author: { id: '../bad', name: 'Bad' } }).some(
        (entry) => entry.path === 'author.id',
      ),
    ).toBe(true)
    expect(
      expectIssues({ ...compassManifest(), author: { id: 'ok', name: 'Ok', url: 'javascript:alert(1)' } }).some(
        (entry) => entry.path === 'author.url',
      ),
    ).toBe(true)
    expect(
      expectIssues({ ...compassManifest(), author: { id: 'ok', name: 'Ok', extra: true } }).some(
        (entry) => entry.path === 'author.extra',
      ),
    ).toBe(true)
  })

  it('peerExports 合法声明去重，非法 trustPolicy / 通配工具 / 未知字段 fail-closed', () => {
    const manifest = expectValid({
      ...compassManifest(),
      peerExports: {
        tools: ['alpha_entity_list', 'alpha_import_file', 'alpha_entity_list'],
        allowShareEntityBindings: true,
        trustPolicy: 'official',
      },
    })
    expect(manifest.peerExports).toEqual({
      tools: ['alpha_entity_list', 'alpha_import_file'],
      allowShareEntityBindings: true,
      trustPolicy: 'official',
    })

    expect(
      expectIssues({ ...compassManifest(), peerExports: { tools: ['plugin:*:read'] } }).some(
        (entry) => entry.path === 'peerExports.tools[0]',
      ),
    ).toBe(true)
    expect(
      expectIssues({ ...compassManifest(), peerExports: { tools: ['alpha_list'], trustPolicy: 'custom' } }).some(
        (entry) => entry.path === 'peerExports.trustPolicy',
      ),
    ).toBe(true)
    expect(
      expectIssues({ ...compassManifest(), peerExports: { tools: ['alpha_list'], unknownKey: 1 } }).some(
        (entry) => entry.path === 'peerExports.unknownKey',
      ),
    ).toBe(true)
  })

  it('peerAccess 合法声明通过校验，拒绝指向自身包 id、非法 targetPackageId 与未知字段', () => {
    const manifest = expectValid({
      ...compassManifest(),
      peerAccess: {
        targetPackageId: 'beta-core',
        tools: ['beta_core_list', 'beta_core_import', 'beta_core_list'],
        shareEntityBindings: true,
        bindingScopes: ['scope-a', 'scope-b', 'scope-a'],
      },
    })
    expect(manifest.peerAccess).toEqual({
      targetPackageId: 'beta-core',
      tools: ['beta_core_list', 'beta_core_import'],
      shareEntityBindings: true,
      bindingScopes: ['scope-a', 'scope-b'],
    })

    const selfRef = expectIssues({
      ...compassManifest(),
      peerAccess: {
        targetPackageId: 'alpha',
        tools: ['alpha_list'],
      },
    })
    expect(selfRef.some((entry) => entry.path === 'peerAccess.targetPackageId')).toBe(true)

    const badTarget = expectIssues({
      ...compassManifest(),
      peerAccess: {
        targetPackageId: '../EvilPkg',
        tools: ['beta_list'],
      },
    })
    expect(badTarget.some((entry) => entry.path === 'peerAccess.targetPackageId')).toBe(true)

    const unknownField = expectIssues({
      ...compassManifest(),
      peerAccess: {
        targetPackageId: 'beta-core',
        tools: ['beta_list'],
        extraField: 'nope',
      },
    })
    expect(unknownField.some((entry) => entry.path === 'peerAccess.extraField')).toBe(true)
  })
})
