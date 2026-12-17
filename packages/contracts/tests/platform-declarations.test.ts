/**
 * 平台包声明层契约单测（`docs/design/03-packages/packages.md` §5 / §6 / §7 / §8）。
 *
 * 覆盖：端点 origin / pathTemplate / maxBytes / 闭集、脚本 limits / permissions 去重 / entry /
 * outputs、source entity / nullPolicy / into 归一化、工具档位推导与 DeclError。
 */
import { describe, expect, it } from 'vitest'
import {
  CSRF_SOURCES,
  ENDPOINT_BODY_ENCODINGS,
  ENDPOINT_EFFECTS,
  ENDPOINT_METHODS,
  ENDPOINT_RESPONSE_KINDS,
  SCRIPT_PERMISSIONS,
  SOURCE_ARTIFACT_KINDS,
  SOURCE_NULL_POLICIES,
  DeclError,
  deriveToolTier,
  toolUsesProvideKey,
  validateEndpointDecl,
  validateScriptManifest,
  validateSourceDecl,
  validateToolDecl,
  type DeclErrorCode,
  type DeclIssue,
  type DeclValidationResult,
  type EndpointDecl,
  type ScriptManifest,
  type SourceDecl,
  type ToolTierLookup,
} from '../src/platform-declarations'
import { deriveToolTier as deriveToolTierFromBarrel, validateEndpointDecl as validateEndpointFromBarrel } from '../src'

const READ_ENDPOINT: EndpointDecl = {
  id: 'compass.get_shop_info',
  method: 'GET',
  origin: 'https://fxg.portal-alpha.com',
  pathTemplate: '/api/shop/common/get_shop_info',
  effect: 'read',
  response: { kind: 'json', schema: './schemas/shop-info.json', maxBytes: 1_048_576 },
}

const SCHEMA = './schemas/shop-info.json'

const WRITE_ENDPOINT: EndpointDecl = {
  ...READ_ENDPOINT,
  id: 'adcenter.budget_update',
  method: 'POST',
  pathTemplate: '/ad/api/budget/update',
  effect: 'write',
}

const GOODS_SCRIPT: ScriptManifest = {
  id: 'compass-goods-daily',
  label: '商品日报',
  entry: './scripts/compass-goods-daily.js',
  session: { platform: 'compass', requireHealth: 'valid' },
  permissions: ['nav', 'dom', 'input', 'wait', 'platform', 'download', 'output', 'session'],
  inputs: { from: { type: 'date', required: true }, to: { type: 'date', required: true } },
  outputs: [{ kind: 'file', name: 'goods-daily', source: 'alpha-compass-all' }],
  limits: {
    step_timeout_ms: 30_000,
    total_timeout_ms: 900_000,
    max_steps: 500,
    max_poll_attempts: 120,
    max_artifact_bytes: 10_485_760,
  },
}

const ADCENTER_SOURCE: SourceDecl = {
  id: 'alpha-adcenter-omni',
  artifact: { kind: 'xlsx' },
  entity: 'workspace.goods',
  grain: 'day',
  nullPolicy: 'nullable',
  emptySentinels: ['-', '', '数据暂未更新'],
  keys: { goods: '商品ID', date: '日期' },
  fields: { 'workspace.goods.ads_cost_omni': { column: '整体消耗', unit: 'yuan' } },
}

/** 断言校验成功并返回归一化声明。 */
function expectOk<T>(result: DeclValidationResult<T>): T {
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error(result.issues.map((entry) => entry.message).join('；'))
  return result.decl
}

/** 断言校验失败并返回全部问题。 */
function expectIssues<T>(result: DeclValidationResult<T>): DeclIssue[] {
  expect(result.ok).toBe(false)
  if (result.ok) throw new Error('期望校验失败，但声明被接受')
  return result.issues
}

function expectDeclError(run: () => unknown, code: DeclErrorCode): void {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(DeclError)
    if (error instanceof DeclError) expect(error.code).toBe(code)
    return
  }
  throw new Error(`期望抛出 DeclError(${code})`)
}

function endpoint(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...READ_ENDPOINT, ...overrides }
}

function script(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...GOODS_SCRIPT, ...overrides }
}

function source(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...ADCENTER_SOURCE, ...overrides }
}

function tierLookup(): ToolTierLookup {
  return {
    endpoints: new Map<string, EndpointDecl>([
      [READ_ENDPOINT.id, READ_ENDPOINT],
      [WRITE_ENDPOINT.id, WRITE_ENDPOINT],
    ]),
    scripts: new Set(['compass-goods-daily']),
    actions: new Set(['adcenter.set_budget']),
    identities: new Set(['alpha.compass.identity']),
  }
}

describe('声明闭集与设计文档一致', () => {
  it('端点、脚本、source 闭集与 packages §7/§8 对齐', () => {
    expect(ENDPOINT_METHODS).toEqual(['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD'])
    expect(ENDPOINT_EFFECTS).toEqual(['read', 'write'])
    expect(ENDPOINT_RESPONSE_KINDS).toEqual(['json', 'text', 'base64', 'hostFetch'])
    expect(CSRF_SOURCES).toEqual(['cookie', 'meta', 'windowVar'])
    expect(SCRIPT_PERMISSIONS).toEqual([
      'nav',
      'dom',
      'input',
      'wait',
      'platform',
      'fetch',
      'download',
      'output',
      'session',
    ])
    expect(SOURCE_ARTIFACT_KINDS).toEqual(['xlsx', 'csv'])
    expect(SOURCE_NULL_POLICIES).toEqual(['nullable', 'reject_row'])
  })
})

describe('validateEndpointDecl', () => {
  it('接受合法端点并原样保留已声明字段（不保留未知字段）', () => {
    const decl = expectOk(
      validateEndpointDecl({
        ...endpoint(),
        csrf: { source: 'cookie', name: 'csrftoken', header: 'x-csrf-token' },
        gate: { capability: 'endpoint:alpha.compass.get_shop_info', redact: ['cookie', 'authorization'] },
      }),
    )
    expect(decl.id).toBe('compass.get_shop_info')
    expect(decl.method).toBe('GET')
    expect(decl.effect).toBe('read')
    expect(decl.csrf).toEqual({ source: 'cookie', name: 'csrftoken', header: 'x-csrf-token' })
    expect(decl.gate).toEqual({
      capability: 'endpoint:alpha.compass.get_shop_info',
      redact: ['cookie', 'authorization'],
    })
  })

  it('未知字段 fail-closed 并带字段路径', () => {
    const top = expectIssues(validateEndpointDecl({ ...endpoint(), extra: 'ignored' }))
    expect(top.some((entry) => entry.path === 'extra')).toBe(true)

    const response = expectIssues(
      validateEndpointDecl(endpoint({ response: { kind: 'json', schema: SCHEMA, maxBytes: 1, extra: 1 } })),
    )
    expect(response.some((entry) => entry.path === 'response.extra')).toBe(true)

    const csrf = expectIssues(validateEndpointDecl(endpoint({ csrf: { source: 'cookie', name: 'x', extra: 1 } })))
    expect(csrf.some((entry) => entry.path === 'csrf.extra')).toBe(true)

    const gate = expectIssues(validateEndpointDecl(endpoint({ gate: { capability: 'endpoint:alpha.x', extra: 1 } })))
    expect(gate.some((entry) => entry.path === 'gate.extra')).toBe(true)
  })

  it('拒绝非对象输入', () => {
    for (const input of [null, undefined, 42, 'endpoint', [], true]) {
      expect(validateEndpointDecl(input).ok).toBe(false)
    }
  })

  it('拒绝非 https origin、带路径或用户信息的 origin', () => {
    const cases: unknown[] = [
      'http://fxg.portal-alpha.com',
      'https://',
      'https://fxg.portal-alpha.com/api',
      'https://fxg.portal-alpha.com?x=1',
      'https://user@fxg.portal-alpha.com',
      'fxg.portal-alpha.com',
      42,
    ]
    for (const origin of cases) {
      const issues = expectIssues(validateEndpointDecl(endpoint({ origin })))
      expect(issues.some((entry) => entry.code === 'invalid-decl' && entry.path === 'origin')).toBe(true)
    }
  })

  it('pathTemplate 必须以 / 开头且不含主机、协议、.. 或空白', () => {
    const cases = ['api/shop', '/a/../b', 'https://evil.example/x', '//evil.example/x', '/a b', '', '/a?x=1']
    for (const pathTemplate of cases) {
      const issues = expectIssues(validateEndpointDecl(endpoint({ pathTemplate })))
      expect(issues.some((entry) => entry.path === 'pathTemplate')).toBe(true)
    }
  })

  it('response.maxBytes 必须是正整数', () => {
    for (const maxBytes of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '1024']) {
      const issues = expectIssues(validateEndpointDecl(endpoint({ response: { kind: 'json', maxBytes } })))
      expect(issues.some((entry) => entry.path === 'response.maxBytes')).toBe(true)
    }
  })

  it('method / effect / response.kind / csrf.source 闭集', () => {
    expect(expectIssues(validateEndpointDecl(endpoint({ method: 'TRACE' })))[0]?.path).toBe('method')
    expect(expectIssues(validateEndpointDecl(endpoint({ effect: 'admin' })))[0]?.path).toBe('effect')
    expect(
      expectIssues(validateEndpointDecl(endpoint({ response: { kind: 'binary', maxBytes: 1024 } })))[0]?.path,
    ).toBe('response.kind')
    expect(expectIssues(validateEndpointDecl(endpoint({ csrf: { source: 'header', name: 'x' } })))[0]?.path).toBe(
      'csrf.source',
    )
  })

  it('csrf.name / gate.capability 不得为空', () => {
    const csrfIssues = expectIssues(validateEndpointDecl(endpoint({ csrf: { source: 'cookie', name: ' ' } })))
    expect(csrfIssues.some((entry) => entry.path === 'csrf.name')).toBe(true)

    const gateIssues = expectIssues(validateEndpointDecl(endpoint({ gate: { capability: '' } })))
    expect(gateIssues.some((entry) => entry.path === 'gate.capability')).toBe(true)

    const redactIssues = expectIssues(
      validateEndpointDecl(endpoint({ gate: { capability: 'endpoint:alpha.x', redact: ['cookie', ''] } })),
    )
    expect(redactIssues.some((entry) => entry.path === 'gate.redact[1]')).toBe(true)
  })

  it('id 必须形如 <platform>.<name>', () => {
    for (const id of ['compass', 'compass.', '.get_shop_info', 'compass..x', 'compass x']) {
      const issues = expectIssues(validateEndpointDecl(endpoint({ id })))
      expect(issues.some((entry) => entry.path === 'id')).toBe(true)
    }
    expect(expectOk(validateEndpointDecl(endpoint({ id: 'adcenter.roi2_account_list' }))).id).toBe(
      'adcenter.roi2_account_list',
    )
  })
})

describe('validateScriptManifest', () => {
  it('接受合法清单并去重 permissions', () => {
    const decl = expectOk(
      validateScriptManifest(script({ permissions: ['nav', 'download', 'nav', 'platform', 'platform'] })),
    )
    expect(decl.permissions).toEqual(['nav', 'download', 'platform'])
    expect(decl.limits.total_timeout_ms).toBe(900_000)
    expect(decl.outputs).toEqual([{ kind: 'file', name: 'goods-daily', source: 'alpha-compass-all' }])
  })

  it('limits 五项都必须是正整数', () => {
    const fields = [
      'step_timeout_ms',
      'total_timeout_ms',
      'max_steps',
      'max_poll_attempts',
      'max_artifact_bytes',
    ] as const
    for (const field of fields) {
      for (const value of [0, -1, 1.5, Number.NaN, '30']) {
        const issues = expectIssues(
          validateScriptManifest(script({ limits: { ...GOODS_SCRIPT.limits, [field]: value } })),
        )
        expect(issues.some((entry) => entry.path === `limits.${field}`)).toBe(true)
      }
    }

    const missing = expectIssues(
      validateScriptManifest(script({ limits: { ...GOODS_SCRIPT.limits, max_steps: undefined } })),
    )
    expect(missing.some((entry) => entry.path === 'limits.max_steps')).toBe(true)
  })

  it('entry 必须以 ./ 开头且不得逃出包目录', () => {
    for (const entry of ['scripts/x.js', './', './../x.js', '.\\x.js']) {
      const issues = expectIssues(validateScriptManifest(script({ entry })))
      expect(issues.some((entry) => entry.path === 'entry')).toBe(true)
    }
  })

  it('permissions 闭集且不重复', () => {
    const issues = expectIssues(validateScriptManifest(script({ permissions: ['nav', 'root'] })))
    expect(issues.some((entry) => entry.path === 'permissions[1]')).toBe(true)
  })

  it('outputs 非空且 kind 闭集', () => {
    expect(expectIssues(validateScriptManifest(script({ outputs: [] })))[0]?.path).toBe('outputs')
    const badKind = expectIssues(validateScriptManifest(script({ outputs: [{ kind: 'binary', name: 'x' }] })))
    expect(badKind.some((entry) => entry.path === 'outputs[0].kind')).toBe(true)
    const noName = expectIssues(validateScriptManifest(script({ outputs: [{ kind: 'file' }] })))
    expect(noName.some((entry) => entry.path === 'outputs[0].name')).toBe(true)
  })

  it('session.requireHealth / inputs.type 闭集，id 非空', () => {
    expect(
      expectIssues(validateScriptManifest(script({ session: { platform: 'compass', requireHealth: 'stale' } })))[0]
        ?.path,
    ).toBe('session.requireHealth')
    expect(expectIssues(validateScriptManifest(script({ inputs: { from: { type: 'file' } } })))[0]?.path).toBe(
      'inputs.from.type',
    )
    expect(expectIssues(validateScriptManifest(script({ id: '' })))[0]?.path).toBe('id')
    expect(
      expectOk(validateScriptManifest(script({ session: { platform: 'compass', requireHealth: 'challenge' } }))).session
        .requireHealth,
    ).toBe('challenge')
  })
})

describe('validateSourceDecl', () => {
  it('接受设计文档的 into 写法并归一化为顶层字段', () => {
    const decl = expectOk(
      validateSourceDecl({
        id: 'alpha-adcenter-omni',
        artifact: { kind: 'xlsx' },
        into: { entity: 'workspace.goods', grain: 'day', keys: { goods: '商品ID', date: '日期' } },
        nullPolicy: 'nullable',
        emptySentinels: ['-', '', '数据暂未更新'],
        fields: { 'workspace.goods.ads_cost_omni': { column: '整体消耗', unit: 'yuan' } },
      }),
    )
    expect(decl.entity).toBe('workspace.goods')
    expect(decl.grain).toBe('day')
    expect(decl.keys).toEqual({ goods: '商品ID', date: '日期' })
    expect(decl.emptySentinels).toEqual(['-', '', '数据暂未更新'])
    expect(decl.fields?.['workspace.goods.ads_cost_omni']).toEqual({ column: '整体消耗', unit: 'yuan' })
  })

  it('同时接受顶层 entity / grain / keys 写法', () => {
    const decl = expectOk(validateSourceDecl(source()))
    expect(decl.entity).toBe('workspace.goods')
    expect(decl.keys).toEqual({ goods: '商品ID', date: '日期' })
  })

  it('into 与顶层写法同时出现时拒收', () => {
    const issues = expectIssues(validateSourceDecl(source({ into: { entity: 'workspace.goods', grain: 'day' } })))
    expect(issues.some((entry) => entry.path === 'into')).toBe(true)
  })

  it('entity 必须含 .、nullPolicy / artifact.kind / dateBasis 闭集、id 非空', () => {
    expect(expectIssues(validateSourceDecl(source({ entity: 'commerce' })))[0]?.path).toBe('entity')
    expect(expectIssues(validateSourceDecl(source({ nullPolicy: 'coerce_zero' })))[0]?.path).toBe('nullPolicy')
    expect(expectIssues(validateSourceDecl(source({ artifact: { kind: 'json' } })))[0]?.path).toBe('artifact.kind')
    expect(expectIssues(validateSourceDecl(source({ dateBasis: 'calendar_day' })))[0]?.path).toBe('dateBasis')
    expect(expectIssues(validateSourceDecl(source({ completeness: 'full' })))[0]?.path).toBe('completeness')
    expect(expectIssues(validateSourceDecl(source({ id: ' ' })))[0]?.path).toBe('id')
  })

  it('into.grain 缺失、fields.column 缺失时报出字段路径', () => {
    const issues = expectIssues(
      validateSourceDecl({
        id: 'alpha-compass-orders',
        artifact: { kind: 'csv' },
        into: { entity: 'workspace.order_item' },
        nullPolicy: 'reject_row',
      }),
    )
    expect(issues.some((entry) => entry.path === 'into.grain')).toBe(true)

    const fieldIssues = expectIssues(validateSourceDecl(source({ fields: { 'workspace.goods.x': { unit: 'yuan' } } })))
    expect(fieldIssues.some((entry) => entry.path === 'fields.workspace.goods.x.column')).toBe(true)
  })
})

describe('validateToolDecl', () => {
  it('接受合法工具声明并保留可选 label', () => {
    expect(expectOk(validateToolDecl({ name: 'getShopInfo', uses: 'endpoint:compass.get_shop_info' }))).toEqual({
      name: 'getShopInfo',
      uses: 'endpoint:compass.get_shop_info',
    })
    expect(
      expectOk(
        validateToolDecl({ name: 'collectGoodsDaily', uses: 'script:compass-goods-daily', label: '采集商品日报' }),
      ).label,
    ).toBe('采集商品日报')
  })

  it('name / uses 必须非空且 uses 形如 <prefix>:<id>', () => {
    expect(expectIssues(validateToolDecl({ name: '', uses: 'script:x' }))[0]?.path).toBe('name')
    expect(expectIssues(validateToolDecl({ name: 'x', uses: 'endpoint' }))[0]?.path).toBe('uses')
    expect(expectIssues(validateToolDecl({ name: 'x', uses: 'endpoint:' }))[0]?.path).toBe('uses')
    expect(expectIssues(validateToolDecl({ name: 'x', uses: 'script:y', label: '' }))[0]?.path).toBe('label')
  })
})

describe('deriveToolTier', () => {
  it('read endpoint → read；script → act；action → platform.write', () => {
    const lookup = tierLookup()
    expect(deriveToolTier('endpoint:compass.get_shop_info', lookup)).toBe('read')
    expect(deriveToolTier('script:compass-goods-daily', lookup)).toBe('act')
    expect(deriveToolTier('action:adcenter.set_budget', lookup)).toBe('platform.write')
    expect(deriveToolTier('identity:alpha.compass.identity', lookup)).toBe('read')
  })

  it('写端点不得直接贡献为工具', () => {
    expectDeclError(() => deriveToolTier('endpoint:adcenter.budget_update', tierLookup()), 'WRITE_ENDPOINT_AS_TOOL')
  })

  it('未知前缀 / 未知目标 / 坏格式一律 UNKNOWN_USES，不回退低档位', () => {
    const lookup = tierLookup()
    expectDeclError(() => deriveToolTier('identity:alpha.missing', lookup), 'UNKNOWN_USES')
    expectDeclError(() => deriveToolTier('endpoint:compass.not_declared', lookup), 'UNKNOWN_USES')
    expectDeclError(() => deriveToolTier('script:not-declared', lookup), 'UNKNOWN_USES')
    expectDeclError(() => deriveToolTier('action:not-declared', lookup), 'UNKNOWN_USES')
    expectDeclError(() => deriveToolTier('endpoint', lookup), 'UNKNOWN_USES')
    expectDeclError(() => deriveToolTier('endpoint:', lookup), 'UNKNOWN_USES')
  })

  it('barrel 导出与模块导出一致', () => {
    expect(deriveToolTierFromBarrel).toBe(deriveToolTier)
    expect(validateEndpointFromBarrel).toBe(validateEndpointDecl)
  })
})

describe('EndpointDecl M2 新字段（params / body / match / idempotency）', () => {
  it('params 是 object JSON Schema：required ⊆ properties 且 additionalProperties: false', () => {
    const params = {
      type: 'object',
      properties: {
        shop_id: { type: 'string', description: '店铺 id' },
        page: { type: 'integer', minimum: 1 },
        filter: {
          type: 'object',
          properties: { status: { type: 'string', enum: ['all', 'paid'] } },
          required: ['status'],
          additionalProperties: false,
        },
      },
      required: ['shop_id'],
      additionalProperties: false,
    }
    const decl = expectOk(validateEndpointDecl(endpoint({ params })))
    expect(decl.params?.required).toEqual(['shop_id'])
    expect(decl.params?.properties['filter']).toMatchObject({ type: 'object', additionalProperties: false })

    const missing = expectIssues(
      validateEndpointDecl(endpoint({ params: { ...params, required: ['shop_id', 'absent'] } })),
    )
    expect(missing.some((entry) => entry.path === 'params.required')).toBe(true)

    const open = expectIssues(validateEndpointDecl(endpoint({ params: { ...params, additionalProperties: true } })))
    expect(open.some((entry) => entry.path === 'params.additionalProperties')).toBe(true)

    const notObject = expectIssues(validateEndpointDecl(endpoint({ params: { ...params, type: 'array' } })))
    expect(notObject.some((entry) => entry.path === 'params.type')).toBe(true)

    const unknownProperty = expectIssues(
      validateEndpointDecl(
        endpoint({ params: { ...params, properties: { shop_id: { type: 'nope' } }, required: [] } }),
      ),
    )
    expect(unknownProperty.some((entry) => entry.path === 'params.properties.shop_id.type')).toBe(true)
  })

  it('params 未知字段 fail-closed', () => {
    const issues = expectIssues(
      validateEndpointDecl(
        endpoint({
          params: { type: 'object', properties: {}, required: [], additionalProperties: false, extra: 1 },
        }),
      ),
    )
    expect(issues.some((entry) => entry.path === 'params.extra')).toBe(true)
  })

  it('body.encoding 闭集；GET/HEAD 不得声明 body，POST 可声明', () => {
    expect(ENDPOINT_BODY_ENCODINGS).toEqual(['form', 'json'])
    const getIssues = expectIssues(validateEndpointDecl(endpoint({ body: { encoding: 'form' } })))
    expect(getIssues.some((entry) => entry.path === 'body')).toBe(true)

    const post = expectOk(validateEndpointDecl(endpoint({ method: 'POST', body: { encoding: 'form' } })))
    expect(post.body).toEqual({ encoding: 'form' })

    const badEncoding = expectIssues(
      validateEndpointDecl(endpoint({ method: 'POST', body: { encoding: 'multipart' } })),
    )
    expect(badEncoding.some((entry) => entry.path === 'body.encoding')).toBe(true)

    const unknown = expectIssues(
      validateEndpointDecl(endpoint({ method: 'POST', body: { encoding: 'json', extra: 1 } })),
    )
    expect(unknown.some((entry) => entry.path === 'body.extra')).toBe(true)
  })

  it('effect: read 只允许 GET / HEAD / POST；写方法必须 effect: write', () => {
    for (const method of ['PUT', 'PATCH', 'DELETE'] as const) {
      const readIssues = expectIssues(validateEndpointDecl(endpoint({ method, effect: 'read' })))
      expect(readIssues.some((entry) => entry.path === 'effect')).toBe(true)
      expect(expectOk(validateEndpointDecl(endpoint({ method, effect: 'write' }))).effect).toBe('write')
    }
    expect(expectOk(validateEndpointDecl(endpoint({ method: 'POST', effect: 'read' }))).method).toBe('POST')
    expect(expectOk(validateEndpointDecl(endpoint({ method: 'HEAD', effect: 'read' }))).method).toBe('HEAD')
  })

  it('response.schema 规则：json/text 必填、必须 ./schemas/ 下、base64/hostFetch 不得声明', () => {
    const missing = expectIssues(validateEndpointDecl(endpoint({ response: { kind: 'json', maxBytes: 1024 } })))
    expect(missing.some((entry) => entry.path === 'response.schema')).toBe(true)
    const missingText = expectIssues(validateEndpointDecl(endpoint({ response: { kind: 'text', maxBytes: 1024 } })))
    expect(missingText.some((entry) => entry.path === 'response.schema')).toBe(true)

    for (const schema of [
      'schemas/x.json',
      './other/x.json',
      '../schemas/x.json',
      './schemas/../x.json',
      './schemas/',
    ]) {
      const issues = expectIssues(
        validateEndpointDecl(endpoint({ response: { kind: 'json', schema, maxBytes: 1024 } })),
      )
      expect(
        issues.some((entry) => entry.path === 'response.schema'),
        schema,
      ).toBe(true)
    }

    expect(
      expectOk(validateEndpointDecl(endpoint({ response: { kind: 'base64', maxBytes: 1024 } }))).response.kind,
    ).toBe('base64')
    const base64Schema = expectIssues(
      validateEndpointDecl(endpoint({ response: { kind: 'base64', schema: SCHEMA, maxBytes: 1024 } })),
    )
    expect(base64Schema.some((entry) => entry.path === 'response.schema')).toBe(true)
    const hostFetchSchema = expectIssues(
      validateEndpointDecl(endpoint({ response: { kind: 'hostFetch', schema: SCHEMA, maxBytes: 1024 } })),
    )
    expect(hostFetchSchema.some((entry) => entry.path === 'response.schema')).toBe(true)
  })

  it('match / idempotency 结构校验（本刀不消费）', () => {
    const match = expectOk(
      validateEndpointDecl(
        endpoint({
          match: {
            query: { required: ['shop_id'], allowExtra: true },
            contentTypes: ['application/x-www-form-urlencoded'],
            resourceTypes: ['xhr', 'fetch'],
          },
        }),
      ),
    )
    expect(match.match).toEqual({
      query: { required: ['shop_id'], allowExtra: true },
      contentTypes: ['application/x-www-form-urlencoded'],
      resourceTypes: ['xhr', 'fetch'],
    })

    const badQuery = expectIssues(
      validateEndpointDecl(endpoint({ match: { query: { required: ['shop_id', ''], allowExtra: 'yes' } } })),
    )
    expect(badQuery.some((entry) => entry.path === 'match.query.required[1]')).toBe(true)
    expect(badQuery.some((entry) => entry.path === 'match.query.allowExtra')).toBe(true)

    const unknownMatch = expectIssues(validateEndpointDecl(endpoint({ match: { extra: 1 } })))
    expect(unknownMatch.some((entry) => entry.path === 'match.extra')).toBe(true)

    expect(
      expectOk(validateEndpointDecl(endpoint({ idempotency: { header: 'x-idempotency-key' } }))).idempotency,
    ).toEqual({ header: 'x-idempotency-key' })
    const emptyHeader = expectIssues(validateEndpointDecl(endpoint({ idempotency: { header: ' ' } })))
    expect(emptyHeader.some((entry) => entry.path === 'idempotency.header')).toBe(true)
    const unknownIdempotency = expectIssues(validateEndpointDecl(endpoint({ idempotency: { header: 'x', extra: 1 } })))
    expect(unknownIdempotency.some((entry) => entry.path === 'idempotency.extra')).toBe(true)
  })
})

describe('其余声明的未知字段 fail-closed', () => {
  it('script 清单 / session / inputs / outputs / limits 未知字段', () => {
    expect(expectIssues(validateScriptManifest(script({ extra: 1 }))).some((entry) => entry.path === 'extra')).toBe(
      true,
    )
    expect(
      expectIssues(validateScriptManifest(script({ session: { platform: 'compass', extra: 1 } }))).some(
        (entry) => entry.path === 'session.extra',
      ),
    ).toBe(true)
    expect(
      expectIssues(validateScriptManifest(script({ inputs: { from: { type: 'date', extra: 1 } } }))).some(
        (entry) => entry.path === 'inputs.from.extra',
      ),
    ).toBe(true)
    expect(
      expectIssues(validateScriptManifest(script({ outputs: [{ kind: 'file', name: 'x', extra: 1 }] }))).some(
        (entry) => entry.path === 'outputs[0].extra',
      ),
    ).toBe(true)
    expect(
      expectIssues(validateScriptManifest(script({ limits: { ...GOODS_SCRIPT.limits, extra: 1 } }))).some(
        (entry) => entry.path === 'limits.extra',
      ),
    ).toBe(true)
  })

  it('source 声明 / artifact / fields / detect 未知字段', () => {
    expect(expectIssues(validateSourceDecl(source({ extra: 1 }))).some((entry) => entry.path === 'extra')).toBe(true)
    expect(
      expectIssues(validateSourceDecl(source({ artifact: { kind: 'xlsx', extra: 1 } }))).some(
        (entry) => entry.path === 'artifact.extra',
      ),
    ).toBe(true)
    expect(
      expectIssues(validateSourceDecl(source({ fields: { 'workspace.goods.x': { column: 'a', extra: 1 } } }))).some(
        (entry) => entry.path === 'fields.workspace.goods.x.extra',
      ),
    ).toBe(true)
    expect(
      expectIssues(validateSourceDecl(source({ detect: { requiredColumns: [], extra: 1 } }))).some(
        (entry) => entry.path === 'detect.extra',
      ),
    ).toBe(true)
  })

  it('source detect：requiredColumns / fingerprints 结构校验（宽松指纹）', () => {
    const decl = expectOk(
      validateSourceDecl(
        source({
          detect: {
            requiredColumns: ['商品ID', '日期', '整体消耗'],
            fingerprints: ['sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', 'plain'],
          },
        }),
      ),
    )
    expect(decl.detect).toEqual({
      requiredColumns: ['商品ID', '日期', '整体消耗'],
      fingerprints: ['sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', 'plain'],
    })
    expect(validateSourceDecl(source({ detect: { requiredColumns: [1] } })).ok).toBe(false)
    expect(validateSourceDecl(source({ detect: { fingerprints: [''] } })).ok).toBe(false)
  })

  it('tool 声明未知字段与未知 uses 前缀', () => {
    expect(
      expectIssues(validateToolDecl({ name: 'x', uses: 'script:y', extra: 1 })).some((entry) => entry.path === 'extra'),
    ).toBe(true)
    expect(
      expectIssues(validateToolDecl({ name: 'x', uses: 'mystery:anything' })).some((entry) => entry.path === 'uses'),
    ).toBe(true)
  })
})

describe('toolUsesProvideKey：uses 规范写法与包前缀归一的唯一入口', () => {
  it('规范写法归一为 provides 键', () => {
    expect(toolUsesProvideKey('alpha', 'endpoint:compass.get_shop_info')).toEqual({
      prefix: 'endpoint',
      target: 'compass.get_shop_info',
      provideKey: 'endpoint:alpha.compass.get_shop_info',
    })
    expect(toolUsesProvideKey('alpha', 'script:compass-goods-daily')?.provideKey).toBe('script:compass-goods-daily')
    expect(toolUsesProvideKey('alpha', 'action:adcenter.set_budget')?.provideKey).toBe('action:adcenter.set_budget')
    expect(toolUsesProvideKey('alpha', 'identity:compass')?.provideKey).toBe('identity:compass')
  })

  it('包 id 与端点 id 首段相同时规范写法仍成立（mentor/mentor.sold_items）', () => {
    expect(toolUsesProvideKey('mentor', 'endpoint:mentor.sold_items')).toEqual({
      prefix: 'endpoint',
      target: 'mentor.sold_items',
      provideKey: 'endpoint:mentor.mentor.sold_items',
    })
  })

  it('显式包前缀写法不再兼容：归一结果不会命中 provides 键', () => {
    expect(toolUsesProvideKey('alpha', 'endpoint:alpha.compass.get_shop_info')?.provideKey).toBe(
      'endpoint:alpha.alpha.compass.get_shop_info',
    )
  })

  it('畸形 / 未知前缀返回 undefined', () => {
    expect(toolUsesProvideKey('alpha', 'endpoint')).toBeUndefined()
    expect(toolUsesProvideKey('alpha', 'endpoint:')).toBeUndefined()
    expect(toolUsesProvideKey('alpha', 'mystery:x')).toBeUndefined()
  })
})
