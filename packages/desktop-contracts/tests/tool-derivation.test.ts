/**
 * 工具派生契约单测（`docs/design/03-packages/packages.md` §5 / §10.4、`docs/decisions/0048`）。
 *
 * 覆盖：四类 active 目标（endpoint→read、script→act、identity→read、action→platform.write）、
 * gated 节点原因透传、optional 缺依赖、未提供键、写端点当工具、未知 / 畸形 uses、
 * 同键 active 优先、active 优先于 inactive 的稳定输出顺序。
 */
import { describe, expect, it } from 'vitest'
import {
  deriveActiveTools,
  type DerivedTool,
  type InactiveTool,
  type ToolDeclarationSet,
  type ToolDerivation,
} from '../src/tool-derivation'
import { deriveActiveTools as deriveActiveToolsFromBarrel } from '../src'
import { resolveComponentGraph } from '../src/platform-package'
import type { EndpointDecl } from '../src/platform-declarations'
import type { GraphResolution, PackageComponent, PlatformPackageManifest } from '../src/platform-package'

const PLATFORM: PackageComponent = {
  id: 'compass.platform',
  kind: 'platform',
  activation: 'required',
  requires: [],
  provides: ['platform:compass'],
}

const IDENTITY: PackageComponent = {
  id: 'compass.identity',
  kind: 'identity',
  activation: 'required',
  requires: ['platform:compass', 'service:signedFetch'],
  provides: ['identity:alpha.compass.identity'],
}

const ENDPOINTS: PackageComponent = {
  id: 'compass.endpoints',
  kind: 'endpoints',
  activation: 'required',
  requires: ['platform:compass', 'service:signedFetch'],
  provides: ['endpoint:alpha.compass.get_shop_info', 'endpoint:alpha.adcenter.budget_update'],
}

const GOODS_SCRIPT: PackageComponent = {
  id: 'compass.scripts.goods',
  kind: 'script',
  activation: 'optional',
  requires: ['identity:alpha.compass.identity', 'service:scriptRuns'],
  provides: ['script:compass-goods-daily'],
}

const BUDGET_ACTION: PackageComponent = {
  id: 'adcenter.actions.budget',
  kind: 'action',
  activation: 'required',
  requires: ['platform:compass'],
  provides: ['action:adcenter.set_budget'],
}

/** 依赖已满足但闸门（订单端点录制）未满足的 gated 节点。 */
const ORDERS_GATED: PackageComponent = {
  id: 'compass.endpoints.orders',
  kind: 'endpoints',
  activation: 'gated',
  gate: { reason: 'not-recorded' },
  requires: ['platform:compass'],
  provides: ['endpoint:alpha.compass.orders'],
}

/** 缺宿主 Seam 的 optional 节点。 */
const DELIVERY_OPTIONAL: PackageComponent = {
  id: 'compass.scripts.delivery',
  kind: 'script',
  activation: 'optional',
  requires: ['platform:compass', 'service:deliveryRuns'],
  provides: ['script:compass-delivery-analysis'],
}

const READ_ENDPOINT: EndpointDecl = {
  id: 'compass.get_shop_info',
  method: 'GET',
  origin: 'https://fxg.portal-alpha.com',
  pathTemplate: '/api/shop/common/get_shop_info',
  effect: 'read',
  response: { kind: 'json', schema: './schemas/shop-info.json', maxBytes: 1_048_576 },
}

const ORDERS_ENDPOINT: EndpointDecl = {
  ...READ_ENDPOINT,
  id: 'compass.orders',
  pathTemplate: '/api/order/list',
}

const WRITE_ENDPOINT: EndpointDecl = {
  ...READ_ENDPOINT,
  id: 'adcenter.budget_update',
  method: 'POST',
  pathTemplate: '/ad/api/budget/update',
  effect: 'write',
}

const TOOLS = [
  { name: 'alpha_compass_identity', uses: 'identity:alpha.compass.identity' },
  { name: 'alpha_compass_collectGoodsDaily', uses: 'script:compass-goods-daily' },
  { name: 'alpha_compass_collectOrders', uses: 'endpoint:compass.orders' },
  { name: 'alpha_compass_getShopInfo', uses: 'endpoint:compass.get_shop_info' },
  { name: 'alpha_compass_setBudget', uses: 'action:adcenter.set_budget' },
  { name: 'alpha_compass_collectDeliveryAnalysis', uses: 'script:compass-delivery-analysis' },
  { name: 'alpha_compass_missing', uses: 'endpoint:compass.not_declared' },
  { name: 'alpha_compass_budgetWrite', uses: 'endpoint:adcenter.budget_update' },
  { name: 'alpha_compass_mystery', uses: 'mystery:anything' },
  { name: 'alpha_compass_malformed', uses: 'endpoint' },
] as const

function compassManifest(): PlatformPackageManifest {
  return {
    id: 'alpha',
    version: '1.0.0',
    sdk: 1,
    kind: 'platform',
    origins: ['https://compass.portal-alpha.com', 'https://fxg.portal-alpha.com'],
    permissions: ['nav', 'download'],
    components: [PLATFORM, IDENTITY, ENDPOINTS, GOODS_SCRIPT, BUDGET_ACTION, ORDERS_GATED, DELIVERY_OPTIONAL],
  }
}

/** 宿主已就绪的 Seam；不含 gate:compass.endpoints.orders 与 service:deliveryRuns。 */
function hostKeys(): Set<string> {
  return new Set(['service:signedFetch', 'service:scriptRuns'])
}

function compassResolution(): GraphResolution {
  return resolveComponentGraph(compassManifest(), hostKeys())
}

function declarations(overrides: Partial<ToolDeclarationSet> = {}): ToolDeclarationSet {
  return {
    tools: TOOLS,
    endpoints: new Map<string, EndpointDecl>([
      [READ_ENDPOINT.id, READ_ENDPOINT],
      [ORDERS_ENDPOINT.id, ORDERS_ENDPOINT],
      [WRITE_ENDPOINT.id, WRITE_ENDPOINT],
    ]),
    scripts: new Set(['compass-goods-daily', 'compass-delivery-analysis']),
    actions: new Set(['adcenter.set_budget']),
    identities: new Set(['alpha.compass.identity']),
    ...overrides,
  }
}

function derive(): ToolDerivation {
  return deriveActiveTools(compassManifest(), compassResolution(), declarations())
}

function findActive(result: ToolDerivation, name: string): DerivedTool {
  const tool = result.active.find((entry) => entry.name === name)
  if (tool === undefined)
    throw new Error(`期望 ${name} 处于 active：${result.issues.map((entry) => entry.message).join('；')}`)
  return tool
}

function findInactive(result: ToolDerivation, name: string): InactiveTool {
  const tool = result.inactive.find((entry) => entry.name === name)
  if (tool === undefined) throw new Error(`期望 ${name} 处于 inactive`)
  return tool
}

describe('deriveActiveTools：active 工具档位只由 uses 推导', () => {
  it('active endpoint → read', () => {
    const tool = findActive(derive(), 'alpha_compass_getShopInfo')
    expect(tool).toEqual({
      name: 'alpha_compass_getShopInfo',
      uses: 'endpoint:compass.get_shop_info',
      tier: 'read',
    })
  })

  it('active script → act', () => {
    const tool = findActive(derive(), 'alpha_compass_collectGoodsDaily')
    expect(tool).toEqual({ name: 'alpha_compass_collectGoodsDaily', uses: 'script:compass-goods-daily', tier: 'act' })
  })

  it('active identity → read', () => {
    const tool = findActive(derive(), 'alpha_compass_identity')
    expect(tool).toEqual({
      name: 'alpha_compass_identity',
      uses: 'identity:alpha.compass.identity',
      tier: 'read',
    })
  })

  it('active action → platform.write', () => {
    const tool = findActive(derive(), 'alpha_compass_setBudget')
    expect(tool).toEqual({
      name: 'alpha_compass_setBudget',
      uses: 'action:adcenter.set_budget',
      tier: 'platform.write',
    })
  })

  it('barrel 导出同一函数', () => {
    const fromBarrel = deriveActiveToolsFromBarrel(compassManifest(), compassResolution(), declarations())
    expect(fromBarrel.active.map((tool) => tool.name)).toEqual(derive().active.map((tool) => tool.name))
  })
})

describe('deriveActiveTools：inactive 工具与原因', () => {
  it('gated 节点提供的 endpoint → inactive not-recorded', () => {
    const result = derive()
    const tool = findInactive(result, 'alpha_compass_collectOrders')
    expect(tool).toEqual({
      name: 'alpha_compass_collectOrders',
      uses: 'endpoint:compass.orders',
      reason: 'not-recorded',
    })
    expect(result.active.map((entry) => entry.name)).not.toContain('alpha_compass_collectOrders')
  })

  it('optional 节点缺宿主依赖 → dependency-missing', () => {
    const result = derive()
    expect(findInactive(result, 'alpha_compass_collectDeliveryAnalysis')).toEqual({
      name: 'alpha_compass_collectDeliveryAnalysis',
      uses: 'script:compass-delivery-analysis',
      reason: 'dependency-missing',
    })
    expect(result.active.map((entry) => entry.name)).not.toContain('alpha_compass_collectDeliveryAnalysis')
  })

  it('无人提供的键 → dependency-missing', () => {
    expect(findInactive(derive(), 'alpha_compass_missing')).toEqual({
      name: 'alpha_compass_missing',
      uses: 'endpoint:compass.not_declared',
      reason: 'dependency-missing',
    })
  })
})

describe('deriveActiveTools：声明错误只记 issues', () => {
  it('write endpoint 作为工具 → issue 且不 active', () => {
    const result = derive()
    const issue = result.issues.find((entry) => entry.name === 'alpha_compass_budgetWrite')
    expect(issue?.message).toContain('写端点')
    expect(result.active.map((entry) => entry.name)).not.toContain('alpha_compass_budgetWrite')
    expect(result.inactive.map((entry) => entry.name)).not.toContain('alpha_compass_budgetWrite')
  })

  it('未知 uses 前缀 → issue 且不 active', () => {
    const result = derive()
    const issue = result.issues.find((entry) => entry.name === 'alpha_compass_mystery')
    expect(issue?.message).toContain('未知 uses 前缀：mystery')
    expect(result.active.map((entry) => entry.name)).not.toContain('alpha_compass_mystery')
  })

  it('畸形 uses → issue 且不 active', () => {
    const result = derive()
    const issue = result.issues.find((entry) => entry.name === 'alpha_compass_malformed')
    expect(issue?.message).toContain('无法解析工具 uses')
    expect(result.active.map((entry) => entry.name)).not.toContain('alpha_compass_malformed')
  })
})

describe('deriveActiveTools：激活优先级与输出稳定性', () => {
  it('inactive 与 active 节点提供同 key 时 active 优先', () => {
    const activeProvider: PackageComponent = {
      id: 'compass.identity.active',
      kind: 'identity',
      activation: 'required',
      requires: [],
      provides: ['identity:alpha.compass.identity'],
    }
    const inactiveProvider: PackageComponent = {
      id: 'compass.identity.gated',
      kind: 'identity',
      activation: 'gated',
      gate: { reason: 'not-recorded' },
      requires: [],
      provides: ['identity:alpha.compass.identity'],
    }
    // 清单顺序故意把 inactive 节点写在前面，active 优先不依赖书写顺序。
    const manifest: PlatformPackageManifest = {
      ...compassManifest(),
      components: [inactiveProvider, activeProvider],
    }
    const resolution: GraphResolution = {
      active: [activeProvider],
      inactive: [{ componentId: inactiveProvider.id, reason: 'not-recorded' }],
      issues: [],
    }
    const result = deriveActiveTools(manifest, resolution, declarations({ tools: [TOOLS[0]] }))

    expect(result.active).toEqual([
      { name: 'alpha_compass_identity', uses: 'identity:alpha.compass.identity', tier: 'read' },
    ])
    expect(result.inactive).toEqual([])
  })

  it('active / inactive / issues 保持 tools.yaml 顺序且重复调用结果一致', () => {
    const result = derive()

    expect(result.active).toEqual([
      { name: 'alpha_compass_identity', uses: 'identity:alpha.compass.identity', tier: 'read' },
      { name: 'alpha_compass_collectGoodsDaily', uses: 'script:compass-goods-daily', tier: 'act' },
      { name: 'alpha_compass_getShopInfo', uses: 'endpoint:compass.get_shop_info', tier: 'read' },
      { name: 'alpha_compass_setBudget', uses: 'action:adcenter.set_budget', tier: 'platform.write' },
    ])
    expect(result.inactive.map((entry) => entry.name)).toEqual([
      'alpha_compass_collectOrders',
      'alpha_compass_collectDeliveryAnalysis',
      'alpha_compass_missing',
    ])
    expect(result.issues.map((entry) => entry.name)).toEqual([
      'alpha_compass_budgetWrite',
      'alpha_compass_mystery',
      'alpha_compass_malformed',
    ])
    expect(derive()).toEqual(result)
  })
})

describe('uses 规范写法统一', () => {
  /** 包 id 与端点 id 首段相同：`mentor` + 端点 `mentor.sold_items`（撞名场景）。 */
  function mentorFixture(uses: string): ToolDerivation {
    const platform: PackageComponent = {
      id: 'mentor.platform',
      kind: 'platform',
      activation: 'required',
      requires: [],
      provides: ['platform:mentor'],
    }
    const endpoints: PackageComponent = {
      id: 'mentor.endpoints',
      kind: 'endpoints',
      activation: 'required',
      requires: ['platform:mentor'],
      provides: ['endpoint:mentor.mentor.sold_items'],
    }
    const manifest: PlatformPackageManifest = {
      id: 'mentor',
      version: '1.0.0',
      sdk: 1,
      kind: 'platform',
      origins: ['https://analytics.mentor.example'],
      components: [platform, endpoints],
    }
    const resolution = resolveComponentGraph(manifest, new Set())
    const soldItems: EndpointDecl = {
      id: 'mentor.sold_items',
      method: 'GET',
      origin: 'https://analytics.mentor.example',
      pathTemplate: '/api/sold_items',
      effect: 'read',
      response: { kind: 'json', schema: './schemas/sold-items.json', maxBytes: 1_048_576 },
    }
    return deriveActiveTools(manifest, resolution, {
      tools: [{ name: 'mentor.sold_items', uses }],
      endpoints: new Map([[soldItems.id, soldItems]]),
      scripts: new Set(),
      actions: new Set(),
      identities: new Set(),
    })
  }

  it('包 id 与端点首段相同时，规范写法 endpoint:mentor.sold_items 仍派生 read', () => {
    const result = mentorFixture('endpoint:mentor.sold_items')
    expect(result.active).toEqual([{ name: 'mentor.sold_items', uses: 'endpoint:mentor.sold_items', tier: 'read' }])
    expect(result.inactive).toEqual([])
    expect(result.issues).toEqual([])
  })

  it('显式包前缀写法不再被 normalize 兼容：inactive（与 loader 同口径拒收）', () => {
    const result = mentorFixture('endpoint:mentor.mentor.sold_items')
    expect(result.active).toEqual([])
    expect(result.inactive).toEqual([
      { name: 'mentor.sold_items', uses: 'endpoint:mentor.mentor.sold_items', reason: 'dependency-missing' },
    ])
    expect(result.issues).toEqual([])
  })
})
